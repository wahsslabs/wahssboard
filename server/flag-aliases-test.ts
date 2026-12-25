// The other names of the CLI's flags (FLAG_ALIASES in write-fields.ts): each one must still
// lead to its flag. They are in people's saved commands.
import { FLAG_ALIASES } from './write-fields.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}

const EXPECTED = {
  kolumn: 'column', varde: 'value', värde: 'value', prio: 'value', prioritet: 'value', typ: 'type',
  storlek: 'size', planerad: 'planned', tilldelad: 'assigned', description: 'body', beskrivning: 'body',
  titel: 'title', projekt: 'project', sektion: 'section', rubrik: 'section', 'med-kort': 'with-cards',
};
for (const [alias, flag] of Object.entries(EXPECTED)) eq(FLAG_ALIASES[alias], flag, `--${alias} means --${flag}`);
eq(Object.keys(FLAG_ALIASES).sort(), Object.keys(EXPECTED).sort(), 'every alias is in the list above');

console.log(`\nflag-aliases-test: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
