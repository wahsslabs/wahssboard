// The saved settings of the board (ui-state.ts): what happens to column ids when the file is
// loaded. The rest of the module is tested in unit-test.ts.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadUiState } from './ui-state.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), 'wahss-ui-state-'));
try {
  const file = join(dir, 'ui-state.json');
  const hidden = ['pausat', 'constructor', 'toString', '__proto__', 'ready'];
  writeFileSync(file, JSON.stringify({ hiddenCols: { Demo: hidden }, collapsedCols: { Demo: ['framtid', 'constructor'] } }));
  const state = loadUiState(file);
  // `## Constructor` is an ordinary column, and its id must survive a restart.
  eq(state.hiddenCols, { Demo: ['waiting', 'constructor', 'toString', '__proto__', 'ready'] }, 'hidden columns: only the old ids are translated');
  eq(state.collapsedCols, { Demo: ['later', 'constructor'] }, 'collapsed columns: only the old ids are translated');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nui-state-test: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
