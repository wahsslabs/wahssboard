// Type checks the tests (tsconfig.tests.json, not strict). They import files that are written
// for strict, and without strict `if (!r.ok) … r.error` does not narrow a union: errors in code
// that is right. TypeScript has no setting per file, so errors in files that the strict
// programs check are dropped here.
//
// It must never drop too much. Which files are strict comes from tsc in every run, and
// whatever is not expected is an error: a line of output that is not understood, an exit code
// without an error, strict programs without the files in REQUIRED, and a test on disk that the
// test program does not have. tools/typecheck-tests-test.ts tries each of them.
//
// Run: node tools/typecheck-tests.ts [--root DIR]   (--root is for that test)
import { spawnSync } from 'node:child_process';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { readdirSync, realpathSync } from 'node:fs';

const TSC = resolve(import.meta.dirname, '..', 'node_modules', 'typescript-7', 'bin', 'tsc');
// server/ with bin/, and src/.
export const STRICT_PROGRAMS = ['tsconfig.strict.json', 'tsconfig.src.json'];
export const TEST_PROGRAM = 'tsconfig.tests.json';
const REQUIRED = ['server/parser.ts', 'bin/wahss.ts'];    // without these, the strict programs are the wrong ones
const ERROR_LINE = /^(.+)\((\d+),(\d+)\): (?:error|warning|message) TS\d+: /;
const ERROR_WITHOUT_FILE = /^(?:error|warning|message) TS\d+: /;
export class Unexpected extends Error {}
const inside = (root, f) => { const r = relative(root, f); return r !== '' && !r.startsWith('..') && !isAbsolute(r); };

// Takes the output of tsc (--pretty false), its exit code and the strict files as absolute paths.
export function filterOutput(output, status, owned, root) {
  if (status === 0 && output.trim() === '') return { kept: [], dropped: [] };
  if (status !== 1 && status !== 2) throw new Unexpected(`tsc ended with ${status}`);
  const errors = [];
  for (const line of output.split(/\r?\n/)) {
    if (line === '') continue;
    const m = ERROR_LINE.exec(line);
    if (m) { errors.push({ file: resolve(root, m[1]), lines: [line] }); continue; }
    if (ERROR_WITHOUT_FILE.test(line)) { errors.push({ file: null, lines: [line] }); continue; }
    if (/^\s/.test(line) && errors.length) { errors.at(-1).lines.push(line); continue; }
    throw new Unexpected(`a line from tsc was not understood: ${JSON.stringify(line.slice(0, 120))}`);
  }
  if (errors.length === 0) throw new Unexpected(`tsc ended with ${status} but gave no error`);
  const kept = errors.filter(d => d.file === null || !owned.has(d.file));
  return { kept, dropped: errors.filter(d => !kept.includes(d)) };
}

function tsc(root, args) {
  const r = spawnSync(process.execPath, [TSC, ...args], { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw new Unexpected(`tsc could not be started: ${r.error.message}`);
  return r;
}
function filesIn(root, program) {
  const r = tsc(root, ['-p', program, '--listFilesOnly']);
  if (r.status !== 0) throw new Unexpected(`${program} could not be listed (exit ${r.status}):\n${r.stdout}${r.stderr}`);
  return new Set(r.stdout.split(/\r?\n/).filter(l => isAbsolute(l)).map(l => realpathSync(l))
    .filter(f => inside(root, f) && !f.split(sep).includes('node_modules')));
}
export function check(rootIn) {
  const root = realpathSync(rootIn);
  const owned = new Set();
  for (const p of STRICT_PROGRAMS) for (const f of filesIn(root, p)) owned.add(f);
  for (const a of REQUIRED) if (!owned.has(resolve(root, a))) throw new Unexpected(`${STRICT_PROGRAMS.join(', ')} are not the right strict programs: they lack ${a}`);
  const inProgram = filesIn(root, TEST_PROGRAM);
  const onDisk = readdirSync(resolve(root, 'server'), { recursive: true })
    .filter(f => String(f).endsWith('-test.ts')).map(f => resolve(root, 'server', String(f)));
  if (onDisk.length === 0) throw new Unexpected('there are no test files in server/');
  const missing = onDisk.filter(f => !inProgram.has(f));
  if (missing.length) throw new Unexpected(`${TEST_PROGRAM} lacks test files: ${missing.map(f => relative(root, f)).join(', ')}`);
  const r = tsc(root, ['-p', TEST_PROGRAM, '--pretty', 'false']);
  return filterOutput(r.stdout + r.stderr, r.status, owned, root);
}

if (import.meta.main) {
  const i = process.argv.indexOf('--root');
  const root = i === -1 ? resolve(import.meta.dirname, '..') : process.argv[i + 1];
  try {
    const { kept, dropped } = check(root);
    if (dropped.length) console.error(`${dropped.length} errors dropped in files that ${STRICT_PROGRAMS.join(', ')} check as strict`);
    if (kept.length) {
      console.log(kept.flatMap(d => d.lines).join('\n'));
      process.exit(1);
    }
  } catch (e) {
    if (!(e instanceof Unexpected)) throw e;
    console.error(`✗ type check of the tests: ${e.message}`);
    process.exit(1);
  }
}
