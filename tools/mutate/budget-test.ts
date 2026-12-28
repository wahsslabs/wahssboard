// Tests of the mutation runner: the estimate and the budget, how a list is divided, the options
// for parts, node_modules, and the registry in the copy.
//
// The division is tried on the real guards.json, so a new target or weight is tested here
// without anybody thinking of it.
//
// A slow computer must not change the result. The run that is refused has an estimate far over
// its budget, and the run that is let through one far under.
//
// Run: node tools/mutate/budget-test.ts

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_BUDGET_S, PACK_TARGET_S, estimateRun, fmtDuration, formatPartitionProblems, formatRefusal,
  listFingerprint, parsePart, partitionTargets, readWeights,
} from './budget.ts';
import { findNodeModulesUp } from './node-modules.ts';
import { emptyRegistryError } from '../registry-check.ts';

const RUN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'run.ts');

let passed = 0;
let failed = 0;
function ok(cond, label, detail = '') {
  if (cond) { passed += 1; return; }
  failed += 1;
  console.log(`FAIL  ${label}${detail ? `\n${detail}` : ''}`);
}
function eq(got, want, label) {
  ok(JSON.stringify(got) === JSON.stringify(want), label,
    `  expected: ${JSON.stringify(want)}\n  got:      ${JSON.stringify(got)}`);
}

// --- 1. The estimate ---------------------------------------------------------

const mut = (name, command?) => ({ name, file: 'x', from: 'a', to: 'b', ...(command ? { command } : {}) });

{
  // The baseline once, and one run per mutation, for each command.
  const muts = [mut('a1', 'A'), mut('b1', 'B'), mut('b2', 'B'), mut('b3', 'B')];
  const est = estimateRun(muts, 'TOP', new Map([['A', 10_000], ['B', 100_000]]));
  eq(est.totalMs, 10_000 * 2 + 100_000 * 4, 'estimate = baseline × (1 + mutations), added up over the commands');
  eq(est.complete, true, 'every command measured: complete');
  eq(est.perCommand[0].cmd, 'B', 'the most expensive command first');
  eq(est.perCommand[0].count, 3, 'the most expensive command: number of targets');

  const inherit = estimateRun([mut('m1'), mut('m2')], 'TOP', new Map([['TOP', 60_000]]));
  eq(inherit.totalMs, 60_000 * 3, 'targets without a command use the one at the top');
  eq(inherit.perCommand.map((p) => p.cmd), ['TOP'], 'they are counted under that command');

  // A command that was not measured gives a lower limit, not a silent zero.
  const partial = estimateRun(muts, 'TOP', new Map([['B', 100_000]]));
  eq(partial.complete, false, 'a command that was not measured makes the estimate incomplete');
  eq(partial.totalMs, 100_000 * 4, 'it counts as 0, so the total is a lower limit');

  const msg = formatRefusal(est, DEFAULT_BUDGET_S);
  ok(msg.includes(fmtDuration(est.totalMs)), 'the message has the estimated time', msg);
  ok(msg.includes('"B"'), 'the message names the most expensive command', msg);
  ok(msg.includes('b1') && msg.includes('b3'), 'the message lists the targets that run it', msg);
  ok(msg.includes('NARROWEST'), 'the message says what to do', msg);
  ok(msg.includes('--long'), 'the message mentions --long', msg);
  const lower = formatRefusal(partial, DEFAULT_BUDGET_S);
  ok(lower.includes('at least '), 'an incomplete estimate says "at least"', lower);

  eq(DEFAULT_BUDGET_S, 25 * 60, 'the budget is 25 min unless another is given');
  eq(fmtDuration(2130_000), '35 min 30 s', 'fmtDuration: minutes and seconds');
}

// --- 2. The real runner ------------------------------------------------------
//
// The target is a file that every copy has: the heading of the README. The command prints a FAIL
// line when it is broken, so that the result is read as an assertion.

const TARGET = { file: 'tools/mutate/README.md', from: '# The mutation runner', to: '# Another heading' };
const CHECK = "grep -q '^# The mutation runner' tools/mutate/README.md || { echo 'FAIL heading'; exit 1; }";
const dir = mkdtempSync(path.join(tmpdir(), 'wahss-budget-test-'));

function drive(spec, flags = [], env = {}) {
  const specFile = path.join(dir, `spec-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(specFile, JSON.stringify(spec));
  const r = spawnSync(process.execPath, [RUN, specFile, ...flags], { encoding: 'utf8', timeout: 180_000, env: { ...process.env, ...env } });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

try {
  // A. The slow command is at the top and the targets have none: the mistake the budget is for.
  //    The estimate is at least 8 s and the budget 4 s. A slow computer only makes it larger.
  const heavyTop = {
    command: `sleep 2; ${CHECK}`,
    mutations: ['one', 'two', 'three'].map((n) => ({ name: `target ${n}`, ...TARGET })),
  };
  const a = drive(heavyTop, ['--budget-s', '4']);
  ok(a.status !== 0, 'a slow command at the top: the runner refuses', a.out);
  ok(/the run would take/.test(a.out), 'the refusal has the estimate', a.out);
  ok(a.out.includes(`"sleep 2; ${CHECK}"`) || a.out.includes('The most expensive command'), 'the refusal names the most expensive command', a.out);
  ok(a.out.includes('target one'), 'the refusal lists the targets that run it', a.out);
  ok(!/\[1\/3\]/.test(a.out), 'the refusal comes BEFORE the first mutation', a.out);

  // B. --long runs the same list with the same budget.
  const b = drive(heavyTop, ['--budget-s', '4', '--long']);
  eq(b.status, 0, '--long: the run goes through though the estimate is over the budget');
  ok(/\[3\/3\]/.test(b.out) && /All 3 mutations were killed/.test(b.out), '--long: all three mutations were run and killed', b.out);

  // 6. The registry. The round-trip test reads the one that was copied, and the variables that
  //    point to another must not reach it.
  const reg = {
    mutations: [{
      name: 'CRLF is no longer made LF',
      file: 'server/parser.ts',
      from: "  return text.replace(/\\r\\n/g, '\\n');",
      to: '  return text;',
      command: 'test -z "$WAHSS_CONFIG$WAHSS_STATE_DIR" && node server/roundtrip-test.ts',
    }],
  };
  const home = path.join(dir, 'home');
  mkdirSync(path.join(home, '.wahss'), { recursive: true });
  const noVariables = { HOME: home, WAHSS_CONFIG: '', WAHSS_STATE_DIR: '' };
  // An echo prints the line: roundtrip-test.ts itself fails on an empty registry where the server
  // has written (tools/registry-check.ts), and then the runner would not be tested.
  const echo = { mutations: [{ ...reg.mutations[0], command: "echo 'Coverage: 0 of 0 registered PLAN.md round-tripped.'" }] };
  const empty = drive(echo, [], noVariables);
  ok(empty.status === 1 && /the baseline read 0 of 0/.test(empty.out) && !/\[1\/1\]/.test(empty.out), 'no registry: the run stops before the first mutation', empty.out);
  // In a clean clone the made-up plans are enough. Where the server has written,
  // an empty registry is a lost one, and they are not. The copy does not get the state of the server,
  // so there it is the runner that says so.
  const allowed = emptyRegistryError('') === null;
  const samples = drive(reg, [], noVariables);
  ok(samples.status === (allowed ? 0 : 1) && (allowed ? /green on the made-up plans only/ : /empty or missing|the baseline read 0 of 0/).test(samples.out),
    `no registry, ${allowed ? 'nothing written: the made-up plans are the baseline' : 'the server has written: stops'}`, samples.out);
  const written = path.join(dir, 'state');
  mkdirSync(written);
  writeFileSync(path.join(written, 'last-server-writes.json'), '{"X":1}');
  const lost = drive({ mutations: [{ ...reg.mutations[0], command: `${echo.mutations[0].command}; echo 'Made-up plans: 5 read.'` }] }, [], { ...noVariables, WAHSS_STATE_DIR: written });
  ok(lost.status === 1 && /the baseline read 0 of 0/.test(lost.out), 'a lost registry stops the run also when the made-up plans were read', lost.out);
  const planFile = path.join(dir, 'PLAN.md');
  writeFileSync(planFile, '# X – Plan\n\n## Backlog\n\n## Done\n');
  const entry = (n) => ({ name: `X${n}`, path: planFile });
  writeFileSync(path.join(home, '.wahss', 'config.json'), JSON.stringify({ projects: [entry(1)] }));
  const fromHome = drive(reg, [], noVariables);
  ok(fromHome.status === 0 && /the round trip read 1 of 1/.test(fromHome.out), 'the registry in HOME goes along into the copy', fromHome.out);
  const otherRegistry = path.join(dir, 'other.json');
  writeFileSync(otherRegistry, JSON.stringify({ projects: [entry(1), entry(2)] }));
  const fromVariable = drive(reg, [], { HOME: home, WAHSS_CONFIG: otherRegistry, WAHSS_STATE_DIR: dir });
  ok(fromVariable.status === 0 && /the round trip read 2 of 2/.test(fromVariable.out), 'WAHSS_CONFIG: the file it points to goes along, the variable does not', fromVariable.out);

  // A path that starts with `~/` is found through a link, whatever the folder is called, and an
  // absolute one as it is.
  const inHome = path.join(home, 'my work', 'board');
  mkdirSync(inHome, { recursive: true });
  writeFileSync(path.join(inHome, 'PLAN.md'), readFileSync(planFile));
  writeFileSync(path.join(home, '.wahss', 'config.json'), JSON.stringify({
    projects: [{ name: 'Home', path: '~/my work/board/PLAN.md' }, entry(1)],
  }));
  const tilde = drive(reg, [], noVariables);
  ok(tilde.status === 0 && /the round trip read 2 of 2/.test(tilde.out), 'a registry path that starts with ~/ is read in the copy too', tilde.out);

  // C. A command per target, and one at the top that no mutation uses. It fails (`exit 1`), so the
  //    run would stop if it were tried as a baseline.
  const lean = {
    command: 'echo THE_TOP_COMMAND_RAN; exit 1',
    mutations: ['one', 'two', 'three'].map((n) => ({ name: `target ${n}`, ...TARGET, command: CHECK })),
  };
  const c = drive(lean, ['--budget-s', '120']);
  eq(c.status, 0, 'a command per target: goes through within the budget');
  ok(!/THE_TOP_COMMAND_RAN/.test(c.out), 'a command at the top that nobody uses is not run', c.out);
  ok(/All 3 mutations were killed/.test(c.out), 'all three mutations were killed', c.out);
  ok(/Estimated time/.test(c.out), 'the estimate is printed also when the run is let through', c.out);

  // --- 3. The division (budget.ts → partitionTargets), on the real list -------

  const REAL = JSON.parse(readFileSync(path.join(path.dirname(RUN), 'guards.json'), 'utf8'));
  const realTop = REAL.command || 'npm test';
  const realWeights = readWeights(REAL);
  ok(realWeights !== null, 'the real list has weights');
  const realPart = partitionTargets(REAL.mutations, realTop, realWeights);
  eq(realPart.missing, [], 'the real list: every command has a weight');
  eq(realPart.tooHeavy, [], 'the real list: every command fits twice in a part');
  {
    const all = realPart.parts.flatMap((p) => p.indices);
    eq([...all].sort((a, b) => a - b), REAL.mutations.map((_, i) => i),
      'the real list: the parts together are exactly all targets');
    eq(new Set(all).size, all.length, 'the real list: no target is in two parts');
    const over = realPart.parts.filter((p) => p.estS > PACK_TARGET_S);
    eq(over.length, 0, 'the real list: no part is over the limit');
    ok(realPart.parts.length > 1, 'the real list: the list is divided (with one part this test would show nothing)');
  }

  // A new target last in a command must not change which targets are together in the parts of the
  // other commands. Tried for EVERY command in the real list. A target is known by its index in the
  // list from the start, since a new one moves the position of everything after it.
  {
    const groupsOf = (muts, part, keys) => {
      // command -> its parts, each as the keys of its targets, sorted
      const out = new Map();
      for (const p of part.parts) {
        const byCmd = new Map();
        for (const i of p.indices) {
          const cmd = muts[i].command || realTop;
          if (!byCmd.has(cmd)) byCmd.set(cmd, []);
          byCmd.get(cmd).push(keys[i]);
        }
        for (const [cmd, ks] of byCmd) {
          if (!out.has(cmd)) out.set(cmd, []);
          out.get(cmd).push(JSON.stringify(ks));
        }
      }
      for (const v of out.values()) v.sort();
      return out;
    };
    const baseKeys = REAL.mutations.map((_, i) => i);
    const before = groupsOf(REAL.mutations, realPart, baseKeys);
    const commands = [...new Set(REAL.mutations.map((m) => m.command || realTop))];
    const moved = [];
    let bigTried = 0;
    for (const cmd of commands) {
      const last = REAL.mutations.map((m, i) => ((m.command || realTop) === cmd ? i : -1)).filter((i) => i >= 0).pop();
      const muts = [...REAL.mutations];
      const keys = [...baseKeys];
      muts.splice(last + 1, 0, { name: 'NEW', file: 'x', from: 'a', to: 'b', command: cmd });
      keys.splice(last + 1, 0, 'NEW');
      const after = groupsOf(muts, partitionTargets(muts, realTop, realWeights), keys);
      for (const other of commands) {
        if (other === cmd) continue;
        if (JSON.stringify(after.get(other)) !== JSON.stringify(before.get(other))) moved.push(`${cmd} → ${other}`);
      }
      // A command that is cut into pieces: all but the last piece are the same as before.
      const own = before.get(cmd);
      if (own.length > 1) {
        bigTried += 1;
        const ownBefore = realPart.parts.filter((p) => p.commands.length === 1 && p.commands[0].cmd === cmd)
          .map((p) => JSON.stringify(p.indices.map((i) => baseKeys[i])));
        const partAfter = partitionTargets(muts, realTop, realWeights);
        const ownAfter = partAfter.parts.filter((p) => p.commands.length === 1 && p.commands[0].cmd === cmd)
          .map((p) => JSON.stringify(p.indices.map((i) => keys[i])));
        if (JSON.stringify(ownAfter.slice(0, ownBefore.length - 1)) !== JSON.stringify(ownBefore.slice(0, -1))) {
          moved.push(`${cmd}: a piece before the last one changed`);
        }
      }
    }
    eq(moved, [], 'a new target last in a command moves no targets of other commands');
    ok(bigTried > 0, 'control: at least one command is cut into pieces and was tried');
  }

  // The rules of the division, whatever the weights of the real list are.
  {
    const w = new Map([['A', 100], ['B', 10], ['C', 10], ['D', 700]]);
    // A: (1 + k) × 100 ≤ 1200 gives 11 targets per piece.
    const muts = [
      ...Array.from({ length: 25 }, (_, i) => mut(`a${i}`, 'A')),
      ...Array.from({ length: 3 }, (_, i) => mut(`b${i}`, 'B')),
      mut('c0', 'C'),
    ];
    const p = partitionTargets(muts, 'TOP', w);
    eq(p.parts.map((x) => x.indices.length), [11, 11, 3, 4], 'a big command: full pieces in order, and the small ones together in a part');
    eq(p.parts[0].estS, 100 * 12, 'a piece costs weight × (1 + targets)');
    eq(p.parts[3].commands.map((c) => c.cmd), ['B', 'C'], 'the last part has the small commands');
    const heavy = partitionTargets([mut('d0', 'D')], 'TOP', w);
    eq(heavy.parts, null, 'a command whose two runs do not fit: no division');
    eq(heavy.tooHeavy.map((t) => t.cmd), ['D'], 'the command that is too heavy is named');
    ok(formatPartitionProblems(heavy).includes('D'), 'the message names it too');
    const miss = partitionTargets([mut('x', 'X')], 'TOP', w);
    eq(miss.missing, ['X'], 'a command without a weight is named');
  }

  eq(parsePart('2/14'), { k: 2, n: 14 }, 'parsePart: K/N');
  for (const bad of ['0/14', '15/14', 'x', '2', '2/0', undefined]) {
    let threw = false;
    try { parsePart(bad); } catch { threw = true; }
    ok(threw, `parsePart refuses ${JSON.stringify(bad)}`);
  }

  // --- 4. The options for parts. Each run here ends before anything is copied --

  const GUARDS = path.join(path.dirname(RUN), 'guards.json');
  const N = realPart.parts.length;
  const runReal = (flags) => {
    const r = spawnSync(process.execPath, [RUN, GUARDS, ...flags], { encoding: 'utf8', timeout: 60_000 });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  for (const [flags, label] of [
    [['--part', '0/1'], '--part 0/1'],
    [['--part', `${N + 1}/${N}`], '--part N+1/N'],
    [['--part', 'x'], '--part x'],
    [['--part', '2'], '--part 2 without N'],
    [['--part', `1/${N + 3}`], '--part with the wrong N'],
    [['--part', `1/${N}`, '--long'], '--part together with --long'],
  ]) {
    const r = runReal([...flags, '--list']);
    ok(r.status !== 0, `error: ${label}`, r.out);
    ok(!/Copying/.test(r.out), `${label}: nothing was copied`, r.out);
  }
  {
    const r = runReal(['--part', `1/${N + 3}`, '--list']);
    ok(r.out.includes(`The right N is ${N}`), 'the wrong N: the message has the right one', r.out);
  }
  {
    const noWeights = { mutations: [{ name: 'm', ...TARGET, command: CHECK }] };
    const r = drive(noWeights, ['--part', '1/1', '--list']);
    ok(r.status !== 0 && /needs a list with weights/.test(r.out), '--part with a list without weights: error', r.out);
  }
  {
    const k = Math.min(2, N);
    const r = runReal(['--part', `${k}/${N}`, '--list']);
    eq(r.status, 0, '--part K/N --list: passes');
    const want = realPart.parts[k - 1].indices.map((i) => REAL.mutations[i].name);
    const shown = r.out.split('\n').filter((l) => /^ {2}✓ /.test(l)).map((l) => l.replace(/^ {2}✓ /, ''));
    eq([...shown].sort(), [...want].sort(), '--part K/N --list: shows exactly the targets of the part');
    ok(r.out.includes(`part ${k}/${N} of list ${listFingerprint(REAL)}`), '--part prints the part and the hash of the list', r.out);
  }
  {
    const r = runReal(['--list']);
    eq(r.status, 0, '--list without --part: passes with the list as it is');
    ok(r.out.includes(`${N} parts`), '--list shows the number of parts', r.out);
    ok(new RegExp(`✓ ${REAL.mutations.length} guards covered`).test(r.out), '--list without --part shows all targets', r.out);
  }
  {
    // The whole list without --part, --file or --long.
    const r = runReal([]);
    ok(r.status !== 0, 'the whole list without --part: refused', r.out);
    ok(/--part 1\//.test(r.out) && !/Copying/.test(r.out), 'refused before the copy, with advice about --part', r.out);
  }
  {
    const r = runReal(['--file', 'README.md', '--list']);
    ok(r.status !== 0 && /--file without targets/.test(r.out), '--file with a file without targets: error', r.out);
    const file = REAL.mutations[0].file;
    const f = runReal(['--file', file, '--list']);
    eq(f.status, 0, '--file with targets: passes');
    const n = REAL.mutations.filter((m) => m.file === file).length;
    ok(new RegExp(`✓ ${n} guards covered`).test(f.out), '--file shows only the targets of the file', f.out);
  }
  {
    // A weight that is missing stops --part and a real run, but not --list alone.
    const spec = {
      weights: { other: 1 },
      mutations: [{ name: 'm', ...TARGET, command: CHECK }],
    };
    const l = drive(spec, ['--list']);
    eq(l.status, 0, 'a missing weight: --list without --part passes');
    ok(/without a weight/.test(l.out), 'a missing weight: --list says so', l.out);
    const d = drive(spec, ['--part', '1/1']);
    ok(d.status !== 0 && /without a weight/.test(d.out), 'a missing weight: --part fails', d.out);
    const s = drive(spec, []);
    ok(s.status !== 0 && /without a weight/.test(s.out) && !/Copying/.test(s.out), 'a missing weight: a real run fails before the copy', s.out);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// --- 5. node_modules further up ----------------------------------------------
{
  const root = mkdtempSync(path.join(tmpdir(), 'wahss-nm-test-'));
  try {
    const deep = path.join(root, 'a', 'b', 'c');
    mkdirSync(deep, { recursive: true });
    eq(findNodeModulesUp(deep, root), null, 'no node_modules anywhere: null');
    mkdirSync(path.join(root, 'a', 'node_modules'));
    eq(findNodeModulesUp(deep, root), path.join(root, 'a', 'node_modules'), 'node_modules in a folder above is found');
    mkdirSync(path.join(deep, 'node_modules'));
    eq(findNodeModulesUp(deep, root), path.join(deep, 'node_modules'), 'the one in the folder itself comes first');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`\nbudget-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
