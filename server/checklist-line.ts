// The grammar of a checklist item, `- [ ] Text`, and which lines are in a code
// block or an HTML comment. No imports, so that the client can share the module. WHICH lines of a card
// are items is decided by `bodyRows` in parser.ts: a line in a code block or an
// HTML comment is text, although it looks like an item.

const LIST_MARK = '(?:[-*+]|\\d{1,9}[.)])';
const ITEM_RE = new RegExp(`^([ \\t]*${LIST_MARK}[ \\t]+)\\[([ xX])\\]([ \\t]+)(\\S.*)$`);

/** The parts of the item as they are on the line. `lead` is indent, list mark and space. */
export interface ItemLine { lead: string; done: boolean; gap: string; text: string; }

// A line with `<!--` is text: the comment hides the rest of the line from the
// reader, and a click would write to a line that is not shown whole.
export function parseItemLine(line: string): ItemLine | null {
  const m = line.includes('<!--') ? null : ITEM_RE.exec(line);
  return m ? { lead: m[1], done: m[2] !== ' ', gap: m[3], text: m[4].trimEnd() } : null;
}

// Changes the mark in the box and nothing else. A box that is already right is not
// touched: `[X]` stays `[X]`. A line that is not an item stays as it is.
export function setItemDone(line: string, done: boolean): string {
  const item = parseItemLine(line);
  if (!item || item.done === done) return line;
  const at = item.lead.length + 1;
  return line.slice(0, at) + (done ? 'x' : ' ') + line.slice(at + 1);
}

/** The indent in columns. A tab goes to the next multiple of four, as in Markdown. */
export function indentOf(line: string): number {
  let n = 0;
  for (const c of line) {
    if (c === ' ') n++;
    else if (c === '\t') n += 4 - (n % 4);
    else break;
  }
  return n;
}

// Which lines are in a code block (``` or ~~~), the fence lines included.
//
// The opening line may not have more backticks after the fence: a card text on ONE
// line that starts with a code block (`` ```js<br>x<br>``` ``) is complete, and as
// an open block it would hide every item below it. The closing line has the same
// character, at least as many, and nothing else. A fence may be indented or follow
// a list mark, since a code block can be inside an item. A block that is never
// closed goes on to the last line.
const FENCE_OPEN = new RegExp(`^[ \\t]*(?:${LIST_MARK}[ \\t]+)*(\`{3,}(?!\`|.*\`)|~{3,})`);
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/;
export function fenceMask(lines: string[]): boolean[] {
  let open: string | null = null;
  return lines.map(line => {
    if (open === null) {
      open = FENCE_OPEN.exec(line)?.[1] ?? null;
      return open !== null;
    }
    const end = FENCE_CLOSE.exec(line)?.[1];
    if (end && end[0] === open[0] && end.length >= open.length) open = null;
    return true;
  });
}

// Which lines of a card are inside an HTML comment. The only definition: reading and writing
// must agree. Otherwise a field can be written BEHIND a `<!--` that is never closed, where it
// is on disk but never read, and the answer says that it worked.
//
// A line that CONTAINS `<!--` opens the comment and is part of it. A line that contains `-->`
// closes it and is part of it too.
//
// `unclosed` = the comment was never closed in the block, so everything from its first line on
// is hidden.
export function commentMask(lines: string[]): { mask: boolean[]; unclosed: boolean; } {
  const mask = new Array(lines.length).fill(false);
  let inComment = false;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (trimmed.includes('<!--')) inComment = true;
    mask[i] = inComment;
    if (trimmed.includes('-->')) inComment = false;
  }
  return { mask, unclosed: inComment };
}
