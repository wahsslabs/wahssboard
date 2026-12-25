#!/usr/bin/env node
/**
 * The mutation runner: shows that a test really guards the code it is about. It breaks the code
 * in one way at a time and requires the tests to fail each time. A mutation that survives means
 * that no assertion depends on that code. How to use it: README.md in this folder.
 *
 * Three things make the result worth trusting:
 *
 *   1. It changes a COPY of the working tree and never the tree itself. `git checkout` and `git
 *      stash` are no undo: they take uncommitted work with them.
 *
 *   2. It checks that every target is in the copy before anything runs. Otherwise a run against
 *      the wrong version of the code would report that the mutation survived.
 *
 *   3. It reads how many plans the round-trip test read, and not only the exit code. That test
 *      can pass without reading any registered PLAN.md, and then every mutation would seem to
 *      survive.
 *
 * Exit 0: every mutation was killed. Exit 1: anything else.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_BUDGET_S, PACK_TARGET_S, estimateRun, fmtDuration, formatPartitionProblems, formatParts,
  formatRefusal, listFingerprint, parsePart, partitionTargets, readWeights,
} from './budget.ts';
import { findNodeModulesUp } from './node-modules.ts';

// Taken before paths.ts is loaded, since that reads the repository's .env, and nothing there may
// reach a mutation. The copy has a registry and a state folder of its own (buildSandboxHome).
const SUITE_ENV = { ...process.env };
delete SUITE_ENV.WAHSS_CONFIG;
delete SUITE_ENV.WAHSS_STATE_DIR;
const { REGISTRY_PATH } = await import('../../server/paths.ts');
const { emptyRegistryError } = await import('../registry-check.ts');

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_COMMAND = 'npm test';

// Left out of the copy. node_modules is linked instead. logs/ and input/ so that a run never
// reads or changes the state of a real server, and .env so that a mutation cannot use the keys.
const EXCLUDES = [
  './node_modules',
  './logs',
  './input',
  './.env',
  './.env.local',
  // The runner's own HOME. It is in the tree when the runner is started from inside a copy, as
  // budget-test.ts is in a mutation run, and would collide with the one of the new copy.
  './.mutate-home',
];

// Linked into the copy. Without any node_modules the run stops.
const LINKED = ['node_modules'];

// The line that server/roundtrip-test.ts prints, which owns the wording.
const COVERAGE_RE = /Coverage: (\d+) of (\d+) registered PLAN\.md/;
// The made-up plans, read in every run (server/test-plans/).
const SAMPLES_RE = /^Made-up plans: ([1-9]\d*) read\.$/m;
// Commands that must print that line. Without it the test did not run, and the run stops.
const RUNS_ROUNDTRIP_RE = /\bnpm\s+(run\s+)?test\b|roundtrip-test/;

/** Stops the run, but lets `finally` remove the copy. */
class Fatal extends Error {}

// The suite that is running. `detached: true` gives it a process group of its own, which Ctrl-C
// in the terminal does not reach, so a signal here must stop it.
let activeChild = null;

function die(msg) {
  console.error(`❌ mutate: ${msg}`);
  process.exit(1);
}

// --- Input ------------------------------------------------------------------

const USAGE = 'usage: node tools/mutate/run.ts <mutations.json|-> [--keep] [--list] [--long] ' +
  '[--budget-s N] [--part K/N] [--file PATH ...]';

function parseArgs(argv) {
  const opts = {
    keep: false, list: false, long: false, budgetS: DEFAULT_BUDGET_S, part: null, files: [], positional: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--keep') opts.keep = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--long') opts.long = true;
    else if (a === '--part') {
      try {
        opts.part = parsePart(argv[i + 1]);
      } catch (err) {
        die(err.message);
      }
      i += 1;
    } else if (a === '--file') {
      const f = argv[i + 1];
      if (typeof f !== 'string' || f === '' || f.startsWith('--')) die(`--file needs a path. ${USAGE}`);
      opts.files.push(f);
      i += 1;
    } else if (a === '--budget-s') {
      const n = Number(argv[i + 1]);
      if (!Number.isFinite(n) || n <= 0) die(`--budget-s needs a positive number (seconds). ${USAGE}`);
      opts.budgetS = n;
      i += 1;
    } else opts.positional.push(a);
  }
  return opts;
}

function readSpec(args) {
  if (args.length !== 1) die(USAGE);
  let raw;
  try {
    raw = args[0] === '-'
      ? fs.readFileSync(0, 'utf8')
      : fs.readFileSync(path.resolve(args[0]), 'utf8');
  } catch (err) {
    die(`the list of mutations could not be read: ${err.message}`);
  }

  let spec;
  try {
    spec = JSON.parse(raw);
  } catch (err) {
    die(`the list of mutations is not valid JSON: ${err.message}`);
  }
  if (!Array.isArray(spec.mutations) || spec.mutations.length === 0) {
    die('the list needs "mutations", with at least one');
  }
  if (spec.command !== undefined && typeof spec.command !== 'string') {
    die('"command" at the top must be a string');
  }
  if (spec.timeoutMs !== undefined && (!Number.isInteger(spec.timeoutMs) || spec.timeoutMs < 1)) {
    die('"timeoutMs" must be a whole number of milliseconds, 1 or more');
  }
  spec.mutations.forEach((m, i) => {
    for (const field of ['name', 'file', 'from', 'to']) {
      if (typeof m[field] !== 'string') {
        die(`mutation ${i + 1} lacks the text field "${field}"`);
      }
    }
    // `to` may be empty (delete the code) but not `from`, which would match everywhere.
    if (m.from === '') die(`mutation ${i + 1} ("${m.name}") has an empty "from"`);
    if (m.from === m.to) die(`mutation ${i + 1} ("${m.name}") changes nothing: from === to`);
    if (m.count !== undefined && (!Number.isInteger(m.count) || m.count < 1)) {
      die(`mutation ${i + 1} ("${m.name}") has a "count" that is not a whole number, 1 or more`);
    }
    if (m.command !== undefined && typeof m.command !== 'string') {
      die(`mutation ${i + 1} ("${m.name}") has a "command" that is not a string`);
    }
  });
  return spec;
}

// --- The copy ---------------------------------------------------------------

function copyWorkingTree(dest) {
  const excludeArgs = EXCLUDES.flatMap((e) => ['--exclude', e]);
  // .git goes along: checks that ask `git ls-files` which files there are fail without it.
  const res = spawnSync(
    'bash',
    ['-c', `tar -cf - ${excludeArgs.map((a) => `'${a}'`).join(' ')} . | (cd '${dest}' && tar -xf -)`],
    { cwd: REPO_ROOT, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' },
  );
  if (res.status !== 0) {
    throw new Fatal(`the working tree could not be copied: ${(res.stderr || '').trim() || `tar exit ${res.status}`}`);
  }
  for (const rel of LINKED) {
    let src = path.join(REPO_ROOT, rel);
    if (rel === 'node_modules' && !fs.existsSync(src)) {
      src = findNodeModulesUp(REPO_ROOT);
      if (src === null) {
        throw new Fatal(
          `there is no node_modules in ${REPO_ROOT} or above it, so the tests cannot run\n` +
          'in the copy. Run npm install in the working tree (or in the main checkout of a worktree).',
        );
      }
      console.log(`  (no node_modules in the root, linking ${src})`);
    }
    if (!fs.existsSync(src)) continue;
    const target = path.join(dest, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.symlinkSync(src, target);
  }
}

/**
 * A HOME of its own, so that a run never touches the real ~/.wahss/active-lock.json. With an
 * empty one there would be no registry, and the round-trip test would pass without reading a
 * single registered PLAN.md. So the registry is copied. A path in it that starts with `~/` is
 * read from the HOME of the copy, so the first folder of each such path is linked there.
 */
function buildSandboxHome(homeDir) {
  fs.mkdirSync(homeDir, { recursive: true });
  if (fs.existsSync(REGISTRY_PATH)) {
    fs.mkdirSync(path.join(homeDir, '.wahss'));
    fs.copyFileSync(REGISTRY_PATH, path.join(homeDir, '.wahss', 'config.json'));
    for (const name of homeFolders(fs.readFileSync(REGISTRY_PATH, 'utf8'))) {
      const real = path.join(os.homedir(), name);
      if (fs.existsSync(real)) fs.symlinkSync(real, path.join(homeDir, name));
    }
  } else {
    console.log(`  (there is no registry at ${REGISTRY_PATH}, so the copy gets none)`);
  }
}

/** The first folder of every path in the registry that starts with `~/`. */
function homeFolders(registry) {
  let projects;
  try {
    projects = JSON.parse(registry).projects;
  } catch {
    return []; // a registry that cannot be read is an error in the tests, and they say why
  }
  const names = (Array.isArray(projects) ? projects : [])
    .map((p) => p?.path)
    .filter((p) => typeof p === 'string' && p.startsWith('~/'))
    .map((p) => path.normalize(p.slice(2)).split('/')[0]);
  // .wahss has the registry and the state, which must be the ones of the copy.
  return [...new Set<string>(names)].filter((n) => !['', '.', '..', '.wahss'].includes(n));
}

/**
 * Every target must be in the COPY exactly as many times as it says. If the text is missing the
 * run is about another version of the code, and must stop with that as the reason and not report
 * that the mutation survived. With another number, another line than the intended one is tested.
 */
function verifyTargets(copyDir, mutations) {
  const problems = [];
  for (const m of mutations) {
    const abs = resolveInCopy(copyDir, m.file);
    if (abs === null) {
      problems.push(`${m.name}: the path ${m.file} leads out of the copy`);
      continue;
    }
    if (!fs.existsSync(abs)) {
      problems.push(`${m.name}: the file ${m.file} is not in the copy`);
      continue;
    }
    const found = countOccurrences(fs.readFileSync(abs, 'utf8'), m.from);
    const want = m.count ?? 1;
    if (found !== want) {
      problems.push(
        `${m.name}: found "from" ${found} time${found === 1 ? '' : 's'} in ${m.file}, expected ${want}`,
      );
    }
  }
  if (problems.length > 0) {
    console.error('❌ The code to test is not in the copy as the list says:\n');
    problems.forEach((p) => console.error(`   • ${p}`));
    throw new Fatal(
      'No mutation was run. Usually the runner was started in another working tree than the\n' +
      'one with the change, or "from" is not exactly the text in the file.\n' +
      'See tools/mutate/README.md.',
    );
  }
}

/**
 * The path in the copy, or null when it leads out of it. That the working tree is never changed
 * must not depend on nobody writing "../../". The real path is compared, since the copy has
 * links to real folders, like node_modules.
 */
function resolveInCopy(copyDir, rel) {
  const abs = path.resolve(copyDir, rel);
  let root;
  let real;
  try {
    root = fs.realpathSync(copyDir);
    real = fs.existsSync(abs)
      ? fs.realpathSync(abs)
      : path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs));
  } catch {
    return null; // a folder on the way is missing: treated as outside
  }
  return real === root || real.startsWith(`${root}${path.sep}`) ? real : null;
}

function countOccurrences(haystack, needle) {
  let n = 0;
  let i = haystack.indexOf(needle);
  while (i !== -1) {
    n += 1;
    i = haystack.indexOf(needle, i + needle.length);
  }
  return n;
}

// --- Running ----------------------------------------------------------------

/**
 * Runs the command in the copy, with a time limit. The command gets a process group of its own,
 * and the limit stops the whole group. The `timeout` of spawnSync would stop only `bash`: the
 * test under it would go on using the processor, and keep the copy from being removed.
 */
function runSuite(copyDir, command, homeDir, timeoutMs) {
  return new Promise<any>((resolve) => {
    const child = spawn('bash', ['-c', command], {
      cwd: copyDir,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...SUITE_ENV, HOME: homeDir },
    });
    activeChild = child;
    let output = '';
    // setEncoding and not `output += buffer`: a chunk can end in the middle of a character, and
    // then COVERAGE_RE does not find its line.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* the group is already gone */ }
    }, timeoutMs);

    const startedAt = Date.now();
    const done = (status) => {
      clearTimeout(timer);
      activeChild = null;
      resolve({ status, output, timedOut, coverage: parseCoverage(output), ms: Date.now() - startedAt });
    };
    child.on('close', done);
    child.on('error', (err) => {
      output += `\n${err.message}`;
      done(1);
    });
  });
}

/**
 * How many plans the round-trip test read, or null when the command does not run it. The first
 * match is the right one as long as that test comes first in `npm test`, and unit-test.ts does not
 * pass on what it prints when it runs the same test with made-up settings.
 */
function parseCoverage(output) {
  const m = output.match(COVERAGE_RE);
  return m ? { measured: Number(m[1]), registered: Number(m[2]) } : null;
}

// The lines that say what caught the mutation. They must match what the tests print: a word that
// is missing here makes a real assertion look like a crash, which is weaker proof.
const ASSERTION_RE = /^(FAIL|ERROR|([A-Z]+ +){0,2}DIFF)\b/;

// A mutation can cause an endless loop. The output is held until the end, so without a limit
// that would look like a slow test for ever.
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

function failLines(output) {
  return output.split('\n').filter((l) => ASSERTION_RE.test(l.trim()));
}

function tail(output, n) {
  return output.trimEnd().split('\n').slice(-n).join('\n');
}

function truncate(s, n = 100) {
  const oneLine = s.replace(/\n/g, '\\n');
  return oneLine.length > n ? `${oneLine.slice(0, n)}…` : oneLine;
}

/**
 * The line that describes the mutation. If two long texts differ only at the end, the short forms
 * are the same, and then both are shown in full.
 */
function describeChange(from, to) {
  const short = [truncate(from), truncate(to)];
  if (short[0] !== short[1]) return `"${short[0]}" → "${short[1]}"`;
  return `"${from.replace(/\n/g, '\\n')}" → "${to.replace(/\n/g, '\\n')}"`;
}

function indent(s) {
  return s.split('\n').map((l) => `     ${l}`).join('\n');
}

// --- Listing ----------------------------------------------------------------

/**
 * `--list` answers "is this guard tested?" without running anything. Every "from" must still be in
 * the working tree, so a guard that has been rewritten or moved makes the list fail and does not
 * quietly stop being tested. It does not show that the mutations are killed.
 */
function listCoverage(mutations) {
  const byFile = new Map();
  for (const m of mutations) {
    if (!byFile.has(m.file)) byFile.set(m.file, []);
    byFile.get(m.file).push(m);
  }

  let stale = 0;
  console.log('Mutations per file\n');
  for (const [file, mutations] of [...byFile].sort()) {
    console.log(`${file}`);
    for (const m of mutations) {
      // Only read, so there is no need for resolveInCopy.
      const abs = path.join(REPO_ROOT, file);
      const want = m.count ?? 1;
      let found = null;
      try {
        found = countOccurrences(fs.readFileSync(abs, 'utf8'), m.from);
      } catch {
        found = null; // there is no such file
      }
      if (found === want) {
        console.log(`  ✓ ${m.name}`);
      } else {
        stale += 1;
        const reason = found === null
          ? 'the file does not exist'
          : `found ${found} time${found === 1 ? '' : 's'}, expected ${want}`;
        console.log(`  ✗ ${m.name}`);
        console.log(`      STALE: ${reason}`);
      }
    }
    console.log('');
  }

  const n = mutations.length;
  if (stale === 0) {
    console.log(`✓ ${n} guards covered, every target is in the code as the list says.`);
    console.log('  (Only a real run shows that they are KILLED: run it without --list.)');
    return 0;
  }
  console.log(`❌ ${stale} of ${n} targets do not match the code.`);
  console.log('   The guard has been rewritten, moved or removed. Update the list: until then it');
  console.log('   does not test what it says.');
  return 1;
}

// --- Parts ------------------------------------------------------------------

function repoRelative(f) {
  return path.normalize(path.isAbsolute(f) ? path.relative(REPO_ROOT, f) : f);
}

/**
 * Which targets the run is about. A list with weights that needs more than one part is refused
 * before the first baseline, unless `--long` is given: the whole list can take hours.
 */
function selectTargets(spec, opts, topCommand) {
  let weights;
  try {
    weights = readWeights(spec);
  } catch (err) {
    die(err.message);
  }
  if (opts.part && opts.long) die('use either --part or --long: --long runs the whole list, --part one part of it.');
  if (opts.part && !weights) {
    die('--part needs a list with weights ("weights": seconds per run for each command).');
  }

  let pool = spec.mutations;
  const scope = opts.files.length > 0 ? ` (--file ${opts.files.join(' ')})` : '';
  if (opts.files.length > 0) {
    const wanted = opts.files.map(repoRelative);
    const empty = opts.files.filter((f, i) => !pool.some((m) => path.normalize(m.file) === wanted[i]));
    if (empty.length > 0) {
      die(`--file without targets in the list: ${empty.join(', ')}. An empty run would pass without testing anything.`);
    }
    pool = pool.filter((m) => wanted.includes(path.normalize(m.file)));
  }

  const fingerprint = listFingerprint(spec);
  const selected = { mutations: pool, weights, fingerprint, scope, partition: null, banner: null };
  if (!weights) return selected;

  const partition = partitionTargets(pool, topCommand, weights);
  selected.partition = partition;
  const listOnly = opts.list && !opts.part;
  if (!partition.parts) {
    // --list fails only when a target does not match the code. It prints this problem instead.
    if (listOnly) return selected;
    die(`the list cannot be divided:\n${formatPartitionProblems(partition)}`);
  }
  const { parts } = partition;
  if (opts.part) {
    if (opts.part.n !== parts.length) {
      die(
        `--part ${opts.part.k}/${opts.part.n}: the list${scope} has ${parts.length} parts, not ${opts.part.n}.\n` +
        `   The right N is ${parts.length} (list ${fingerprint}). --list shows the parts.`,
      );
    }
    selected.mutations = parts[opts.part.k - 1].indices.map((i) => pool[i]);
    selected.banner = `part ${opts.part.k}/${parts.length} of list ${fingerprint}${scope}`;
    return selected;
  }
  if (listOnly || opts.long || parts.length === 1) return selected;

  const totalS = parts.reduce((a, p) => a + p.estS, 0);
  console.error(
    `❌ mutate: the list${scope} has ${parts.length} parts and would take about ${fmtDuration(totalS * 1000)} ` +
    'in one run.\n   Nothing has been run.\n\n' +
    `${formatParts(parts).join('\n')}\n\n` +
    `   Run one part at a time: --part 1/${parts.length} … --part ${parts.length}/${parts.length} ` +
    `(list ${fingerprint}),\n   or --file PATH for the targets in the files you have changed. --list shows the parts.`,
  );
  process.exit(1);
}

/** The parts, in `--list`. Never makes it fail: only a target that does not match does. */
function listPartition(spec, selected, opts, topCommand) {
  if (!selected.weights) return;
  const used = new Set(spec.mutations.map((m) => m.command || topCommand));
  const unused = [...selected.weights.keys()].filter((c) => !used.has(c));
  console.log('');
  if (opts.part) {
    const part = selected.partition.parts[opts.part.k - 1];
    console.log(`Parts: ${selected.banner}, about ${fmtDuration(part.estS * 1000)} from the weights`);
  } else if (!selected.partition.parts) {
    console.log(`Parts${selected.scope}: cannot be worked out (the targets themselves match)`);
    console.log(formatPartitionProblems(selected.partition));
  } else {
    const { parts } = selected.partition;
    const totalS = parts.reduce((a, p) => a + p.estS, 0);
    console.log(
      `Parts${selected.scope}: ${parts.length} part${parts.length === 1 ? '' : 's'}, about ` +
      `${fmtDuration(totalS * 1000)} in all, at most ${fmtDuration(PACK_TARGET_S * 1000)} per part ` +
      `(list ${selected.fingerprint})`,
    );
    formatParts(parts).forEach((l) => console.log(l));
    console.log(`  Run one: --part K/${parts.length}`);
  }
  if (unused.length > 0) console.log(`  Weights without targets, which can be removed: ${unused.join(', ')}`);
}

// --- Main -------------------------------------------------------------------

const cli = parseArgs(process.argv.slice(2));
const keepCopy = cli.keep;
const spec = readSpec(cli.positional);
const topCommand = spec.command || DEFAULT_COMMAND;
const sel = selectTargets(spec, cli, topCommand);
const targets = sel.mutations;

if (cli.list) {
  if (sel.banner) console.log(`${sel.banner}\n`);
  const rc = listCoverage(targets);
  listPartition(spec, sel, cli, topCommand);
  process.exit(rc);
}
if (sel.banner) console.log(`→ ${sel.banner}: ${targets.length} targets`);
const timeoutMs = spec.timeoutMs || DEFAULT_TIMEOUT_MS;

const copyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wahss-mutate-'));
const homeDir = path.join(copyDir, '.mutate-home');
let exitCode = 0;
let cleanedUp = false;

function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  if (keepCopy) console.log(`\n(the copy is kept: ${copyDir})`);
  // A function and not only `finally`, which does not run after process.exit() or a signal.
  // rmSync does not follow links, so what is behind the links in .mutate-home is not touched.
  else fs.rmSync(copyDir, { recursive: true, force: true });
}

// Without this, Ctrl-C would leave both the running suite and the copy behind.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (activeChild) {
      try { process.kill(-activeChild.pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    console.log(`\n⏹  interrupted (${sig}): stopped the tests and removed the copy.`);
    cleanup();
    process.exit(130);
  });
}

try {
  console.log(`→ Copying the working tree to ${copyDir}`);
  const copyStartedAt = Date.now();
  copyWorkingTree(copyDir);
  buildSandboxHome(homeDir);
  console.log(`  (the copying took ${fmtDuration(Date.now() - copyStartedAt)})`);

  verifyTargets(copyDir, targets);
  console.log(`✓ All ${targets.length} targets are in the copy\n`);

  // One baseline for every command that a mutation uses: a command that already fails would
  // report every mutation as killed. The `command` at the top is not run if no target needs it.
  //
  // The command with the most mutations comes first. The estimate is checked after each
  // baseline, so a list that is far too big stops before the other baselines are run.
  const usage = new Map();
  for (const m of targets) {
    const c = m.command || topCommand;
    usage.set(c, (usage.get(c) || 0) + 1);
  }
  const baselineMs = new Map();
  const baselines = new Map();
  for (const cmd of [...usage.keys()].sort((a, b) => usage.get(b) - usage.get(a))) {
    console.log(`→ Baseline (without mutations): ${cmd}`);
    const baseline = await runSuite(copyDir, cmd, homeDir, timeoutMs);
    if (baseline.timedOut) {
      throw new Fatal(`the baseline did not finish in ${Math.round(timeoutMs / 1000)} s.`);
    }
    if (baseline.status !== 0) {
      console.error('❌ The baseline FAILS, so the mutations would show nothing.\n');
      console.error(tail(baseline.output, 40));
      throw new Fatal('stopping: repair the baseline first.');
    }
    // The exit code is not enough: the round-trip test only warns when a registered PLAN.md is
    // missing, so it can pass without having read any.
    if (baseline.coverage) {
      const { measured, registered } = baseline.coverage;
      // Without a registry the made-up plans must have been read, and the server must never
      // have written from this copy: then the registry is lost, and not just new.
      if (registered === 0 && (emptyRegistryError(REGISTRY_PATH) || !SAMPLES_RE.test(baseline.output))) {
        throw new Fatal(
          `the baseline read 0 of 0 PLAN.md: no project is registered in ${REGISTRY_PATH}.\n` +
          'Mutations in the code that writes would seem to survive.',
        );
      }
      if (measured !== registered) {
        throw new Fatal(
          `the baseline read only ${measured} of ${registered} registered PLAN.md.\n` +
          'Mutations in the code that writes could seem to survive, since not every file\n' +
          'was tried.',
        );
      }
      console.log(registered === 0
        ? `✓ Baseline green on the made-up plans only – no project is registered in ${REGISTRY_PATH}\n`
        : `✓ Baseline passed, the round trip read ${measured} of ${registered}\n`);
    } else if (RUNS_ROUNDTRIP_RE.test(cmd)) {
      throw new Fatal(
        `the command "${cmd}" should have run the round-trip test, but did not print how many\n` +
        'files it read. The test is turned off, or prints something else now.',
      );
    } else {
      console.log('✓ Baseline passed (the command does not run the round-trip test)\n');
    }
    baselines.set(cmd, baseline);
    baselineMs.set(cmd, baseline.ms);
    console.log(`  (the baseline took ${fmtDuration(baseline.ms)})\n`);

    const est = estimateRun(targets, topCommand, baselineMs);
    if (est.totalMs > cli.budgetS * 1000 && !cli.long) {
      throw new Fatal(formatRefusal(est, cli.budgetS));
    }
  }

  const estimate = estimateRun(targets, topCommand, baselineMs);
  const baselinesMs = [...baselineMs.values()].reduce((a, b) => a + b, 0);
  console.log(
    `→ Estimated time: ${fmtDuration(estimate.totalMs)} (budget ${fmtDuration(cli.budgetS * 1000)}` +
    `${cli.long ? ', --long: runs anyway' : ''})\n`,
  );
  const runStartedAt = Date.now();

  const notKilled = [];
  for (const [i, m] of targets.entries()) {
    const abs = resolveInCopy(copyDir, m.file);
    const pristine = fs.readFileSync(abs, 'utf8');
    const command = m.command || topCommand;
    const baseline = baselines.get(command);
    console.log(`→ [${i + 1}/${targets.length}] ${m.name}`);
    console.log(`   ${m.file}: ${describeChange(m.from, m.to)}`);

    fs.writeFileSync(abs, pristine.split(m.from).join(m.to));
    let result;
    try {
      result = await runSuite(copyDir, command, homeDir, timeoutMs);
    } finally {
      fs.writeFileSync(abs, pristine);
    }

    if (result.timedOut) {
      // Neither killed nor survived. Usually an endless loop: a real finding, but no proof that
      // an assertion depends on the code.
      notKilled.push({ ...m, reason: 'timeout' });
      console.log(
        `   TIMEOUT: the tests did not finish in ${Math.round(timeoutMs / 1000)} s, and were\n` +
        '   stopped. Probably the mutation caused an endless loop.\n' +
        '   Raise "timeoutMs" if the tests are just slow.\n',
      );
      continue;
    }

    if (result.status === 0) {
      // A mutation can make the round-trip test read fewer files, for example by breaking how
      // paths are read. That looks like survival but is something else.
      const degraded = result.coverage
        && baseline.coverage
        && result.coverage.measured < baseline.coverage.measured;
      if (degraded) {
        notKilled.push({ ...m, reason: 'inconclusive' });
        console.log(
          `   INCONCLUSIVE: the tests passed but read only ${result.coverage.measured} of ` +
          `${result.coverage.registered} PLAN.md (baseline: ${baseline.coverage.measured}).\n` +
          '   The mutation turned the test off instead of being tried by it.\n',
        );
      } else {
        notKilled.push({ ...m, reason: 'survived' });
        console.log('   SURVIVED: no assertion depends on this code\n');
      }
      continue;
    }
    const fails = failLines(result.output);
    if (fails.length > 0) {
      console.log(`   killed by ${fails.length} assertion${fails.length === 1 ? '' : 's'}:`);
      fails.slice(0, 8).forEach((l) => console.log(`     ${l.trim()}`));
      if (fails.length > 8) console.log(`     … and ${fails.length - 8} more`);
      console.log('');
    } else {
      // Weaker proof than an assertion: a crash can come from something else than what the
      // mutation was meant to try.
      console.log('   killed WITHOUT an assertion (a crash or an early exit), which is weaker proof:');
      console.log(indent(tail(result.output, 6)));
      console.log('');
    }
  }

  console.log('─'.repeat(60));
  console.log(
    `The mutations took ${fmtDuration(Date.now() - runStartedAt)} (estimated ` +
    `${fmtDuration(estimate.totalMs - baselinesMs)}).`,
  );
  if (notKilled.length === 0) {
    console.log(`✓ All ${targets.length} mutations were killed${sel.banner ? ` (${sel.banner})` : ''}`);
  } else {
    exitCode = 1;
    console.log(`❌ ${notKilled.length} of ${targets.length} mutations were NOT killed${sel.banner ? ` (${sel.banner})` : ''}:`);
    notKilled.forEach((m) => console.log(`   • [${m.reason}] ${m.name}  (${m.file})`));
    console.log('\nA mutation that survives means that the tests pass also with the code broken:');
    console.log('they guard something else than they say.');
  }
} catch (err) {
  exitCode = 1;
  if (err instanceof Fatal) console.error(`\n❌ mutate: ${err.message}`);
  else throw err;
} finally {
  cleanup();
}

process.exit(exitCode);
