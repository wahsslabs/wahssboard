// Where the caret goes when a text is rewritten under it.
//
// The panel's editor rewrites its content when the text changes from outside, and the
// browser then puts the caret first. Counted in characters of the plain text:
//
// - if the text BEFORE the caret is the same, the caret stays;
// - otherwise, if the text AFTER it is the same, the place is counted from the end;
// - otherwise it goes last.
export function caretAfterRewrite(before: string, after: string, offset: number): number {
  if (before.slice(0, offset) === after.slice(0, offset)) return offset;
  const tail = before.slice(offset);
  if (after.endsWith(tail)) return after.length - tail.length;
  return after.length;
}
