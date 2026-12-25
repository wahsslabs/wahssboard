// The filter in typecheck-tests.ts takes errors away. Each case is a way for it to take away
// too many. The control shows that the strict file really has an error without strict, or case
// 1 would prove nothing.
//
// Run: node tools/typecheck-tests-test.ts
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, dirname } from 'node:path';
import { filterOutput, Unexpected } from './typecheck-tests.ts';

const FILTER = resolve(import.meta.dirname, 'typecheck-tests.ts');
const TSC = resolve(import.meta.dirname, '..', 'node_modules', 'typescript-7', 'bin', 'tsc');
let passed = 0, failed = 0;
const ok = (v, label, info = '') => {
  if (v) passed++;
  else { failed++; console.log(`FAIL  ${label}${info ? `\n  ${info}` : ''}`); }
};

const BASE = { compilerOptions: { strict: false, noEmit: true, types: [], module: 'nodenext', rewriteRelativeImportExtensions: true, skipLibCheck: true } };
const STRICT = { extends: './tsconfig.json', compilerOptions: { strict: true }, include: ['server', 'bin'], exclude: ['**/*-test.ts'] };
const SRC = { extends: './tsconfig.json', compilerOptions: { strict: true }, include: ['src/lib'] };
const TESTS = { extends: './tsconfig.json', include: ['server/**/*-test.ts'], exclude: [] };
// Without strict, `if (!r.ok)` does not narrow the union: TS2339 there, and none with strict.
const PARSER = [
  "export type R = { ok: true; v: number } | { ok: false; error: string };",
  "export function f(x: number): R { return x ? { ok: true, v: x } : { ok: false, error: 'e' }; }",
  "export function g(r: R): string { if (!r.ok) return r.error; return String(r.v); }",
  '',
].join('\n');
const TEST = "import { f, g } from './parser.ts';\nexport const s: string = g(f(1));\n";

const temp = [];
function fixture({ strict = STRICT, tests = TESTS, files = {} } = {}) {
  const root = realpathSync(mkdtempSync(resolve(tmpdir(), 'typecheck-tests-')));
  temp.push(root);
  const all = {
    'tsconfig.json': JSON.stringify(BASE),
    'tsconfig.strict.json': JSON.stringify(strict),
    'tsconfig.tests.json': JSON.stringify(tests),
    'tsconfig.src.json': JSON.stringify(SRC),
    'src/lib/a.ts': 'export const a = 1;\n',
    'server/parser.ts': PARSER,
    'bin/wahss.ts': 'export const x = 1;\n',
    'server/x-test.ts': TEST,
    ...files,
  };
  for (const [f, t] of Object.entries(all)) {
    mkdirSync(dirname(resolve(root, f)), { recursive: true });
    writeFileSync(resolve(root, f), t);
  }
  return root;
}
const filter = root => spawnSync(process.execPath, [FILTER, '--root', root], { encoding: 'utf8' });
const tsc = (root, p) => spawnSync(process.execPath, [TSC, '-p', p, '--pretty', 'false'], { cwd: root, encoding: 'utf8' });
const show = r => `exit ${r.status}, stdout ${JSON.stringify(r.stdout.slice(0, 300))}, stderr ${JSON.stringify(r.stderr.slice(0, 300))}`;

try {
  // Control
  {
    const root = fixture();
    const t = tsc(root, 'tsconfig.tests.json');
    ok(t.status === 1 && /^server\/parser\.ts\(\d+,\d+\): error TS2339/m.test(t.stdout),
      'control: the test program has an error in server/parser.ts', show(t));
    const s = tsc(root, 'tsconfig.strict.json');
    ok(s.status === 0, 'control: the strict program has none', show(s));
  }
  // 1. An error in a strict file is dropped.
  {
    const r = filter(fixture());
    ok(r.status === 0 && r.stdout === '', '1: an error that is only there without strict is dropped in a strict file, exit 0', show(r));
    ok(/^1 errors dropped in files that tsconfig\.strict\.json, tsconfig\.src\.json check as strict/m.test(r.stderr), '1: ...and stderr says how many', show(r));
  }
  // 2. An error in a test file is kept.
  {
    const r = filter(fixture({ files: { 'server/x-test.ts': TEST + "const n: number = 'x';\n" } }));
    ok(r.status === 1 && /^server\/x-test\.ts\(3,7\): error TS2322/m.test(r.stdout),
      '2: an error in a -test.ts gives exit 1 with file and line', show(r));
    ok(!/server\/parser\.ts/.test(r.stdout), '2: ...and the one in the strict file is still dropped', show(r));
  }
  // 3a. A strict program without files.
  {
    const r = filter(fixture({ strict: { ...STRICT, include: ['empty'] } }));
    ok(r.status === 1 && /✗ type check of the tests: tsconfig\.strict\.json could not be listed/.test(r.stderr),
      '3a: a strict program that cannot be listed is an error', show(r));
  }
  // 3b. The wrong strict program.
  {
    const r = filter(fixture({ strict: { ...STRICT, include: ['src'] }, files: { 'src/a.ts': 'export const a = 1;\n' } }));
    ok(r.status === 1 && /✗ type check of the tests: .*they lack server\/parser\.ts/.test(r.stderr),
      '3b: a strict program without the expected files is an error', show(r));
  }
  // 4. A test file in a subfolder, outside the test program.
  {
    const r = filter(fixture({ tests: { ...TESTS, include: ['server/*-test.ts'] }, files: { 'server/deep/y-test.ts': 'export const y = 1;\n' } }));
    ok(r.status === 1 && /✗ type check of the tests: tsconfig\.tests\.json lacks test files: server\/deep\/y-test\.ts/.test(r.stderr),
      '4: a test file on disk that the program does not have is an error', show(r));
  }
  // 6. The same as 1 for a file that only the src program checks, so that the second program
  //    counts too.
  {
    const r = filter(fixture({ files: {
      'src/lib/a.ts': PARSER,
      'server/x-test.ts': TEST + "import { f as fa, g as ga } from '../src/lib/a.ts';\nexport const t: string = ga(fa(1));\n",
    } }));
    ok(r.status === 0 && r.stdout === '', '6: an error that is only there without strict is dropped in a file in src/, exit 0', show(r));
    ok(/^2 errors dropped in files that /m.test(r.stderr), '6: ...and the errors of both strict programs are counted', show(r));
  }
  // 5. filterOutput() by itself.
  {
    const root = '/root';
    const owned = new Set([resolve(root, 'server/parser.ts')]);
    const diag = 'server/x-test.ts(1,1): error TS2322: x';
    const thrown = (output, status) => { try { filterOutput(output, status, owned, root); return null; } catch (e) { return e; } };
    for (const [name, output, status] of [
      ['an unknown line', `${diag}\nFound 1 error.`, 2],
      ['exit 1 without an error', 'nothing\n', 1],
      ['exit 1 without output', '', 1],
      ['an exit code other than 0, 1 and 2', diag, 3],
      ['a continuation line first', `  continuation\n${diag}`, 2],
    ]) {
      ok(thrown(output, status) instanceof Unexpected, `5: ${name} throws Unexpected`);
    }
    const r = filterOutput(`error TS18003: no files\nserver/parser.ts(2,3): error TS2339: strict\n  continuation\n${diag}\n`, 2, owned, root);
    ok(r.kept.length === 2 && r.kept[0].file === null && r.kept[1].file === resolve(root, 'server/x-test.ts'),
      '5: an error without a file and one in a test file are kept', JSON.stringify(r));
    ok(r.dropped.length === 1 && r.dropped[0].lines.length === 2, '5: the one in the strict file is dropped, with its continuation line', JSON.stringify(r));
    ok(filterOutput('', 0, owned, root).kept.length === 0, '5: exit 0 without output is fine');
  }
} finally {
  for (const d of temp) rmSync(d, { recursive: true, force: true });
}

console.log(`typecheck-tests-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
