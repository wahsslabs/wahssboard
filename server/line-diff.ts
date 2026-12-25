// Which lines of a new text are the old lines? Used when the whole text of a card
// is replaced (setMarkdownInRaw in card-raw.ts): the lines that are in both, in the
// same order, are not touched, so fields and comments between them stay in place.

// The most pairs of lines to compare (changed old lines times changed new lines).
// The table is one byte per pair, and the server answers nobody else meanwhile.
// Above the limit the whole changed part counts as replaced.
const MAX_PAIRS = 25_000_000;

// A line with text weighs more than all the blank lines it can compete with.
// Otherwise two blank lines that happen to match could move a paragraph.
const weight = (row: string) => (row.trim() === '' ? 1 : 10_000);

/** The pairs `[index in a, index in b]` of the lines that are the same, in order. */
export function sameRows(a: string[], b: string[]): [number, number][] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const pairs: [number, number][] = [];
  for (let i = 0; i < start; i++) pairs.push([i, i]);
  const n = a.length - end - start, m = b.length - end - start;
  if (n * m > 0 && n * m <= MAX_PAIRS) {
    // Lines as numbers, so that a comparison does not read the text.
    const ids = new Map<string, number>();
    const number = (row: string) => { const id = ids.get(row) ?? ids.size; ids.set(row, id); return id; };
    const left = Int32Array.from({ length: n }, (_, i) => number(a[start + i]));
    const right = Int32Array.from({ length: m }, (_, j) => number(b[start + j]));
    const weights = Array.from({ length: n }, (_, i) => weight(a[start + i]));
    // best[j]: the heaviest common sequence from line i and line j onwards. `step`
    // remembers the choice: 0 same line, 1 skip in the old text, 2 skip in the new.
    const step = new Uint8Array(n * m);
    let below = new Float64Array(m + 1);
    for (let i = n - 1; i >= 0; i--) {
      const best = new Float64Array(m + 1);
      for (let j = m - 1; j >= 0; j--) {
        if (left[i] === right[j]) best[j] = below[j + 1] + weights[i];
        else if (below[j] >= best[j + 1]) { best[j] = below[j]; step[i * m + j] = 1; } else { best[j] = best[j + 1]; step[i * m + j] = 2; }
      }
      below = best;
    }
    for (let i = 0, j = 0; i < n && j < m;) {
      const way = step[i * m + j];
      if (way === 0) pairs.push([start + i++, start + j++]);
      else if (way === 1) i++;
      else j++;
    }
  }
  for (let k = end; k > 0; k--) pairs.push([a.length - k, b.length - k]);
  return pairs;
}
