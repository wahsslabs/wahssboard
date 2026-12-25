// Which cards share an id (card-lookup.ts) when their titles are only written differently.
// The rest of the check is in stable-id-test.ts.
import { sharedIds } from './card-lookup.ts';
import { parsePlan } from './parser.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}

// Two cards without an Id line. The dates differ, so only the titles can make them alike.
const shared = (a: string, b: string) => sharedIds(parsePlan(
  `# P\n\n## Backlog\n\n### ${a}\nOne.\n- **Added:** 2026-08-01\n\n### ${b}\nTwo.\n- **Added:** 2026-08-02\n`)).size;

eq(shared('Fix the lock', 'FIX the Lock'), 2, 'the same title in another case');
eq(shared('Caf\u00e9', 'Cafe\u0301'), 2, 'the same title with é as one character and as two');
eq(shared('Caf\u00e9', 'Cafe'), 0, 'é and e are different titles');

console.log(`\nshared-id-test: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
