// The hook .claude/hooks/remind-cards.ts, run as Claude Code runs it: as a process with the
// event on stdin, against a real server, in a real git repository.
//
//   node server/remind-cards-test.ts     (npm run test:heavy)

import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const HOOK = join(ROOT, '.claude', 'hooks', 'remind-cards.ts');

let failed = 0, passed = 0;
function check(ok: boolean, label: string, got?: unknown) {
  if (ok) passed++; else { failed++; console.log(`FAIL  ${label}\n  got: ${JSON.stringify(got)}`); }
}

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wahss-remind-')));
const port = await new Promise<number>(r => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => r(port)); });
});
const url = `http://127.0.0.1:${port}`;
const env: Record<string, string | undefined> = { ...process.env };
for (const k of Object.keys(env)) if (/^(WAHSS|GIT)_/.test(k)) delete env[k];
Object.assign(env, {
  HOME: dir, PORT: String(port), WAHSS_URL: url, WAHSS_CONFIG: join(dir, 'config.json'), WAHSS_STATE_DIR: join(dir, 'state'), WAHSS_LOCK_FILE: join(dir, 'lock.json'),
  WAHSS_HOOK_STATE_DIR: dir, WAHSS_HOOK_TIMEOUT_MS: '60000', XPC_SERVICE_NAME: '',
});

const git = (cwd: string, ...args: string[]) => {
  const g = spawnSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, encoding: 'utf8' });
  if (g.status !== 0) throw new Error(`git ${args.join(' ')}: ${g.stderr}`);
};
function run(file: string, args: string[], cwd: string, input = '', extra = {}): Promise<{ code: number | null; out: string; err: string; }> {
  return new Promise(done => {
    const p = spawn(process.execPath, [file, ...args], { cwd, env: { ...env, ...extra } });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.stdin.end(input);
    p.on('close', code => done({ code, out, err }));
  });
}
const hook = (hook_event_name: string, cwd: string, session_id = 's', more = {}, extra = {}) => run(HOOK, [], cwd, JSON.stringify({ hook_event_name, cwd, session_id, ...more }), extra);
const wahss = async (...args: string[]) => {
  const r = await run(join(ROOT, 'bin', 'wahss'), args, repo);
  if (r.code !== 0) throw new Error(`wahss ${args.join(' ')}: ${r.err}`);
  return r.out;
};
const silent = (r: { code: number | null; out: string; err: string; }) => r.code === 0 && r.out === '' && r.err === '';

const repo = join(dir, 'coffee timer'), tree = join(dir, 'tree'), plain = join(dir, 'plain'), stranger = join(dir, 'stranger'), around = join(dir, 'around'), inner = join(around, 'app'), sub = join(dir, 'sub');
for (const d of [join(repo, 'src'), plain, stranger, inner, sub]) mkdirSync(d, { recursive: true });
const PLAN = '# P\n\n## Backlog\n\n### Old promise\n- **Planned:** 2020-01-01\n- **Id:** old-promise\n\n## Doing\n\n### --- A heading\n\n### Fix the timer\n- **Type:** bug\n- **Assigned:** code\n- **Id:** fix-the-timer\n\n## Review\n\n## Done\n';
writeFileSync(join(repo, 'PLAN.md'), PLAN);
writeFileSync(join(repo, '.gitignore'), 'log.txt\n');
writeFileSync(join(repo, 'src', 'a.js'), '1');
writeFileSync(join(repo, 'old.js'), '1');
writeFileSync(join(plain, 'PLAN.md'), PLAN);
git(repo, 'init', '-q'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'start');
git(repo, 'worktree', 'add', '-q', tree);
git(stranger, 'init', '-q');
for (const d of [inner, sub]) writeFileSync(join(d, 'PLAN.md'), PLAN);
git(around, 'init', '-q');
git(sub, 'init', '-q', '--separate-git-dir', join(dir, 'modules-sub'));
writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: [{ name: 'Timer', path: join(repo, 'PLAN.md') }, { name: 'Plain', path: join(plain, 'PLAN.md') }, { name: 'Inner', path: join(inner, 'PLAN.md') }, { name: 'Sub', path: join(sub, 'PLAN.md') }] }));

const server = spawn(process.execPath, [join(ROOT, 'server', 'index.ts')], { cwd: dir, env, stdio: 'ignore' });
try {
  for (const end = Date.now() + 120_000; ;) {
    try { await fetch(`${url}/api/projects`); break; } catch { /* not up yet */ }
    if (Date.now() > end || server.exitCode !== null) throw new Error('the server did not start');
    await new Promise<void>(r => setTimeout(r, 50));
  }

  // ── The start of a session ──
  const first = await hook('SessionStart', join(repo, 'src'));
  check(first.code === 0 && /^Doing \(1\)\n {2}fix-the-timer {2}Fix the timer \(code\)$/m.test(first.out) && /^Review \(0\)$/m.test(first.out), 'the start shows Doing and Review, also from a folder inside the project', first);
  check(/^Due today or earlier \(1\)\n {2}old-promise {2}Old promise, planned 2020-01-01$/m.test(first.out), 'and what is due', first.out);
  check(!first.out.includes('A heading'), 'but no section headings', first.out);
  check(/of the project Timer/.test((await hook('SessionStart', tree, 'tree')).out), 'a git worktree has the board of the main checkout');
  check(/of the project Plain/.test((await hook('SessionStart', plain, 'plain')).out), 'so has a project without git');
  check(silent(await hook('SessionStart', stranger)), 'a folder without a board gets nothing');

  // ── When the agent has answered ──
  const stop = (more = {}) => hook('Stop', repo, 's', more);
  check(silent(await stop()), 'nothing has changed: no reminder');
  writeFileSync(join(repo, 'log.txt'), 'x');
  check(silent(await stop()), 'a file that git ignores is not work');
  writeFileSync(join(repo, 'PLAN-ARCHIVE.md'), '# Archive\n');
  check(silent(await stop()), 'the archive is not work');
  writeFileSync(join(repo, 'src', 'a.js'), '22');
  check(silent(await stop({ stop_hook_active: true })), 'never when the agent goes on because of a hook');
  const reminded = await stop();
  check(reminded.code === 2 && /files in Timer have changed/.test(reminded.err) && reminded.out === '', 'a changed file and no change on the board: a reminder', reminded);
  writeFileSync(join(repo, 'src', 'a.js'), '333');
  check(silent(await stop()), 'only once, also when more has changed');
  await hook('SessionStart', repo, 's', { source: 'compact' });
  check(silent(await stop()), 'and not again because the session was compacted');
  git(repo, 'commit', '-qam', 'fix');
  check((await stop()).code === 2, 'once more after a commit');

  await wahss('move', 'fix-the-timer', 'review');
  check(silent(await stop()), 'a card was moved: no reminder');
  git(repo, 'commit', '-qam', 'the plan');
  check(silent(await stop()), 'a commit alone is not work');
  writeFileSync(join(repo, 'new.js'), '1');
  check((await stop()).code === 2, 'a new file after that is');

  // A commit of a new file and of a deleted one, after the card was moved.
  await wahss('move', 'fix-the-timer', 'doing');
  writeFileSync(join(repo, 'åäö z.js'), '1');
  rmSync(join(repo, 'old.js'));
  check(silent(await stop()), 'a card was moved in the same answer: no reminder');
  git(repo, 'add', '-A');
  check(silent(await stop()), 'to stage new and deleted files is not work');
  git(repo, 'commit', '-qm', 'new and deleted');
  check(silent(await stop()), 'nor is to commit them');

  // A project in a folder of a larger repository, and one whose git folder is somewhere else,
  // as in a submodule.
  await hook('SessionStart', inner, 'inner');
  writeFileSync(join(around, 'other.js'), '1');
  check(silent(await hook('Stop', inner, 'inner')), 'a change beside the project is not its work');
  writeFileSync(join(inner, 'own.js'), '1');
  check((await hook('Stop', inner, 'inner')).code === 2, 'a change in it is');
  check(/of the project Sub/.test((await hook('SessionStart', sub, 'sub')).out), 'a project in a submodule has its board');

  // What was done before the compaction still counts.
  await hook('SessionStart', repo, 'long');
  writeFileSync(join(repo, 'src', 'a.js'), '4444');
  await hook('SessionStart', repo, 'long', { source: 'compact' });
  check((await hook('Stop', repo, 'long')).code === 2, 'work before a compaction is not forgotten');

  await hook('SessionStart', tree, 'tree2');
  writeFileSync(join(tree, 'src', 'a.js'), '55555');
  check((await hook('Stop', tree, 'tree2')).code === 2, 'work in a git worktree counts');
  writeFileSync(join(plain, 'x'), '1');
  check(silent(await hook('Stop', plain, 'plain')), 'without git there is no reminder');
  check(silent(await hook('Stop', repo, 'unknown')), 'a session that began without the hook starts from now');

  // ── It never stands in the way ──
  await hook('SessionStart', repo, 'ready');
  writeFileSync(join(repo, 'src', 'a.js'), '666666');
  const down = { WAHSS_URL: 'http://127.0.0.1:1' };
  check(silent(await hook('Stop', repo, 'ready', {}, down)) && silent(await hook('SessionStart', repo, 's', {}, down)), 'the server is not running: nothing');
  check(silent(await hook('Stop', repo, 'ready', {}, { WAHSS_HOOK_STATE_DIR: join(dir, 'missing') })), 'nowhere to remember: nothing');
  check((await hook('Stop', repo, 'ready')).code === 2, 'CONTROL there was something to say');
  check(silent(await run(HOOK, [], repo, 'not json')), 'broken input: nothing');
} finally {
  server.kill();
  await new Promise(r => (server.exitCode !== null || server.signalCode ? r(null) : server.on('exit', r)));
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nremind-cards-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
