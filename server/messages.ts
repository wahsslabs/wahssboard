// The errors and warnings that the board shows, with a stable code for each text.
//
// An answer has `error` (the English text), `code` and `params` (the values in the
// text). The CLI and the MCP server show `error`. The board looks up the code in its
// language files (`serverText.<code>` in src/i18n/) and shows `error` for a code it
// does not know.
//
// A code never changes its name: an open tab can run an older bundle. The text may
// change freely, and server/i18n-test.ts keeps en.json equal to this file. An error
// that only the CLI, the MCP server or an API call can get has no code.
//
// The errors for people and agents (`team-…`) have a text of their own in `error`, with the options
// of `wahss team`. Here is the text for the board, where the id is a field and not an option.

import { VALID_SIZES } from './fields.ts';

const TEXTS = {
  // Projects, files and the project list
  'project-unknown': 'there is no such project',
  'plan-missing': 'PLAN.md is missing',
  'request-too-large': 'the text is larger than 5 MB, which is the most that Wahssboard takes at once, and nothing was saved',
  'file-is-link': '{file} is a link to {target}, so Wahssboard does not read or write it. Replace the link with the file itself, or add the folder that has the file as a project',
  'file-is-folder': '{path} is a folder, not a file, so Wahssboard does not read or write it. Move it or give it another name, and try again',
  'file-is-special': '{path} is not an ordinary file but something like a pipe or a device, so Wahssboard does not read or write it. Move it or give it another name, and try again',
  'file-unreadable': '{path} cannot be read ({reason}). Give yourself permission to read it, and try again',
  'file-not-utf8': '{path} is not UTF-8 text, so Wahssboard does not read or write it. Save it as UTF-8, and try again',
  'file-read-only': '{path} cannot be changed ({reason}). The file or its folder is read-only. Make it writable, and try again',
  'two-archives': 'there are two archives in {folder}: ARCHIVE.md, the name in earlier versions, and PLAN-ARCHIVE.md. Wahssboard cannot tell which one to use, so it uses neither. Make sure that every card in ARCHIVE.md is in PLAN-ARCHIVE.md too, and then remove ARCHIVE.md',
  'plan-heading-unreadable': 'PLAN.md line {line} (column {column}): the card heading cannot be read: {heading}. Expected "### Title" or "#### Title". The usual reason is an invisible line break in the heading, U+2028, U+2029 or a lone CR. Remove it',
  'plan-column-twice': 'PLAN.md line {first} and line {second}: two headings for the column {name} ({firstHeading} and {secondHeading}). A column can only have one heading. Move the cards under one of them and remove the other',
  'plan-column-same-id': 'PLAN.md line {first} and line {second}: two column headings give the same column id "{id}" ({firstHeading} and {secondHeading}). A column can only have one heading. Rename one of them, or move the cards under one heading and remove the other',
  'registry-unreadable': 'the project list {path} cannot be read: {reason}',
  'registry-broken-link': 'the project list {path} is a symlink to a file that does not exist',
  'registry-missing': 'the project list {path} is missing, but the server has written to projects before ({writes}). Put the file back. To start over with no projects instead, delete {writes}',
  'registry-not-json': 'the project list {path} is not valid JSON: {reason}',
  'registry-invalid': 'the project list {path} is not valid: {reason}',
  // Several writers at the same time
  'file-changed': 'the file changed at the same time',
  'project-paused': '{project} is committing. Try again in a while',
  'queue-not-saved': 'the queue for {project} could not be saved, so nothing was saved. Queued changes are written before newer ones. Try again in a while',
  'card-locked': 'the card is locked',
  'card-just-locked': 'the card was just locked by another client',
  'cards-locked': 'locked cards, nothing was saved: {cards}',
  'lock-held-by-panel': 'the lock was not overridden, because the card is in use. It is open on the board. Close it there and try again',
  'lock-held-by-write': 'the lock was not overridden, because the card is in use. Another change is being written. Try again in a moment',
  'lock-held': 'the lock was not overridden, because the card is in use by {holder}. Release it with wahss end, or wait until the lock runs out',
  // Cards
  'card-unknown': 'there is no card with the id "{id}"',
  'cards-unknown': 'there are no cards with these ids, nothing was saved: {ids}',
  'title-empty': 'the title cannot be empty',
  'title-html': 'a title is plain text and cannot have HTML tags: {tags}. Nothing was saved. To write about a tag, put it in backticks',
  'title-dashes': 'the title of a section heading cannot start with ---, which is how wahss list shows a heading. Nothing was saved. Write "{title}"',
  'html-not-allowed': 'the HTML tag {tags} is not allowed (at "{snippet}"). Nothing was saved. Allowed tags: {allowed}. To write about a tag, put it in backticks',
  'html-comment': 'an HTML comment is not allowed (at "{snippet}"). Nothing was saved. To write about one, put it in backticks',
  'html-word-marks': 'the text has hidden marks from Microsoft Word (at "{snippet}"). Nothing was saved. Remove them, or paste the text without formatting',
  'html-broken': 'the HTML tag {tags} is broken (at "{snippet}"). Nothing was saved. The closing tag has no ">" where it should, and the text up to the next one would be lost',
  'markdown-kept': 'the text of this card is Markdown, and a new text on one line would replace all of it. Nothing was saved. Add text before or after it, or send the whole text as markdown',
  'markdown-key-missing': 'to replace the whole text, send the key of the text you have read, so that nothing somebody else changed is lost. Nothing was saved. Read the card: the key is markdownKey in the API and wahssboard_show_card, and wahss show ID prints it for --markdown-key',
  'card-id-shared': '"{title}" shares its title or its id with another card in PLAN.md, so the change could reach the wrong one. Nothing was saved. Give each card its own id first, with wahss repair --write or the repair message on the board',
  'markdown-changed': 'the text of this card has changed since you read it. Nothing was saved. Read the card again, and make your change in the new text',
  'markdown-field-line': 'this line in the text would become a field of the card: {line}. Nothing was saved. Change the field instead, or write the line in another way',
  'markdown-not-readable': 'the text opens or closes an HTML comment so that other lines of the card would be hidden or shown. Nothing was saved. Close the comment in the text',
  'card-to-heading': 'without text and fields this card would become a section heading. Nothing was saved. Give it a text or a field first, or delete the card',
  'field-twice': '{field} is on {count} lines in this card. The last one is read but the first one would be changed. Nothing was saved. Remove the extra line in PLAN.md, or clear the field',
  'id-would-change': '"{title}" has no id of its own in PLAN.md, so this change cannot be saved yet. Nothing was saved. Repair the ids with Preview repair on the board, or with wahss repair --write, and try again',
  'heading-not-archivable': 'a section heading cannot be archived',
  'comment-unknown': 'there is no comment with that key on the card. It has been edited or deleted. Nothing was saved. Read the card again',
  'comment-unknown-mark': 'the comment has a mark that this version of Wahssboard does not know, and editing it would lose the mark. Nothing was saved. Update Wahssboard, or delete the comment',
  'comment-not-readable': 'the comment could not be read back, because the card has an HTML comment that is never closed. Nothing was saved. Close it in PLAN.md first',
  'item-unknown': 'there is no checklist item with that key on the card. It has been changed or deleted. Nothing was saved. Read the card again',
  'item-has-lines': 'there are lines indented under this checklist item, and they would lose the item they belong to. Nothing was saved. Delete or move those lines first',
  'item-not-readable': 'the checklist could not be read back, because the card has a code block or an HTML comment that is never closed. Nothing was saved. Close it first',
  'item-exists': 'the card already has the checklist item "{item}". The items stay when the text is replaced. Nothing was saved. Send the text without them',
  // Columns and layout
  'column-unknown': 'there is no column "{column}" in {project}. Columns: {columns}',
  'column-unknown-optional': 'there is no column "{column}" in {project}. Columns: {columns}. Add it with wahss column add {column}',
  'column-read-only': 'the column {column} cannot be written to',
  'column-protected': '"{column}" is not a column that can be added or removed',
  'column-exists': 'there is already a column with the id "{column}"',
  'column-has-cards': 'the column "{column}" has cards ({count}). Move them first',
  'layout-card-missing': 'the card "{title}" ({id}) is not in the layout, and would have been deleted. Nothing was saved. Read the board again and try again',
  'layout-card-twice': 'the card "{title}" ({id}) is in the layout {count} times. Nothing was saved. Read the board again and try again',
  'layout-column-unknown': 'there is no column "{column}" in the file. Columns: {columns}. Nothing was saved',
  // People and agents
  'team-name-empty': 'write a name',
  'team-name-long': 'a name can have at most {max} characters. Nothing was saved',
  'team-name-signs': "a name starts with a letter or a digit, and can then also have spaces and . , ' & ( ) + / _ -. Nothing was saved",
  'team-reserved': '"{word}" has a meaning of its own and cannot be used. Nothing was saved',
  'team-id-needed': 'no id can be made from this name. Nothing was saved. Write one yourself, for example kim',
  'team-id-signs': 'an id has the letters a to z in lower case, digits, dots, hyphens and underscores. It starts with a letter and has at most 32 characters. Nothing was saved',
  'team-id-taken': '{who} already has the id "{id}". Nothing was saved. Write another id',
  'team-taken': '"{word}" already means {who}. Nothing was saved. Choose something else',
  'team-id-on-cards': 'cards that already have "{id}" as their assignee, in Done or elsewhere: {count}. Nothing was saved. To give them to the new one, write {id} as the id. For somebody else, write another id, and change the name too if this comes back',
  'team-cards-would-move': 'the name would change who has these cards: {cards}. Nothing was saved',
  'team-unknown': '{who} is no longer in the list. Nothing was saved',
  'team-id-lines': 'the id "{id}" is on several lines in PLAN.md: {lines}. Nothing was saved. Remove all but one of them first',
  'team-name-same': '{who} already has that name',
  'team-no-name': '{who} has no name to remove',
  'team-has-cards': '{who} has cards outside Done ({count}): {cards}. Nothing was saved. Give them to somebody else first',
  'team-name-on-cards': 'these cards have the name {who} written by hand and would lose their assignee: {cards}. Nothing was saved. Give them to somebody else and back again, or run wahss edit CARD-ID --assigned {id}',
  'team-text-below': 'the text below the line in PLAN.md belongs to it (line {line}). Nothing was saved. Move or delete that text first',
  'team-header-open': 'the text before the first column in PLAN.md has an HTML comment or a code block that is never closed, so the name would not be read. Nothing was saved. Close it first',
  // Settings, restart and repair
  'done-keep-invalid': 'doneKeep must be one of {choices} (got {value})',
  'restart-not-service': 'the server does not run as a service that the board can restart. Restart it where you started it',
  'restart-fresh': 'the server already runs the code on disk',
  'restart-git-unknown': 'git did not answer, so the server cannot tell whether its code is committed. Restart it from the terminal',
  'restart-uncommitted': 'the server code has uncommitted changes ({files}). Commit them first',
  'restart-cooldown': 'the server is already restarting',
  'repair-file-changed': 'the file changed after the preview. Preview it again',
  'repair-unreadable': 'PLAN.md cannot be read: {reason}',
  'repair-checks-failed': 'the checks of the repair failed. Nothing was saved',
  'repair-locked': 'cards that the repair would change are locked. Nothing was saved',
  // Warnings on a card
  'warn-id-lines': 'the card has {count} Id lines. A card has one id. The last one is read. Remove the others',
  'warn-id-empty': 'the Id line is empty. The card gets a temporary id until the line is filled in or removed',
  'warn-id-duplicate': 'another card already has the id "{id}". This card has a temporary id for now. Give it one of its own',
  'warn-field-lines': '{field} is on {count} lines. The last one is read, and the field cannot be changed until one line is left',
  'warn-old-field-lines': '{field} is on {count} lines. The last one is read',
  'warn-comment-open': 'an HTML comment is never closed, so everything after it is hidden, fields too',
  'warn-field-bullet': 'the line "{key}" starts with the wrong list mark. A field starts with a hyphen: - **{field}:**',
  'warn-field-spelling': 'the line "{key}" is not read as the field {field}. Write it like this: - **{field}:**',
  'warn-title-emoji': 'the title has a priority emoji. The board shows the value already',
  'warn-value-extra': 'the value "{value}" has more than the word. Write only "{word}" and put the rest in the text',
  'warn-value': 'unknown value "{value}". Allowed: {allowed}',
  'warn-type': 'unknown type "{value}". Allowed: {allowed}',
  'warn-assigned': 'unknown assignee "{value}". Allowed: {allowed}',
  'warn-size': 'unknown size "{value}". Allowed: {allowed}',
  'warn-planned': 'the planned date "{value}" is not a date. Write it as YYYY-MM-DD',
  'warn-html': 'HTML that is not allowed in the text: {found}',
} as const;

export type Code = keyof typeof TEXTS;
export type Params = Record<string, string | number>;
/** A text with its code, as it is in an answer. */
export type Message = { error: string; code: Code; params?: Params; };
/** What an error can have: always the text, and the code when the board can show it. */
export type Coded = { error: string; code?: Code; params?: Params; };

export const CODES = Object.keys(TEXTS) as Code[];
export const textOf = (code: Code): string => TEXTS[code];

export function message(code: Code, params?: Params): Message {
  const error = TEXTS[code].replace(/\{(\w+)\}/g, (whole, name) => (params && name in params ? String(params[name]) : whole));
  return params ? { error, code, params } : { error, code };
}

/** Only the fields of the text from an error, for the answer. */
export function errorBody({ error, code, params }: Coded): Coded {
  return { error, ...(code ? { code } : {}), ...(params ? { params } : {}) };
}

/** Words in a list: `a, b or c`. */
export const orList = (words: readonly string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`);

/** The sizes as they are written on a card. */
export const SIZES_TEXT = orList(VALID_SIZES.map(s => s.toUpperCase()));
