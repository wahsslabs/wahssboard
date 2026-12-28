// Cards are archived while another process renames the archive all the time. Every card that was
// said to be archived must be in the archive afterwards, and so must the one that was there first.
//
//   node server/archive-race-test.ts [FOLDER]
//
// FOLDER is another version of server/ to try. The other process renames in two ways: as `mv`,
// which overwrites, and as `git mv`, which stops when both files exist. Then the owner has to do
// what the error says. archive-file-test.ts tries every single moment, but only one or two at a
// time and never in the middle of a call. This finds what follows from many of them.
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [NEW, OLD] = ['PLAN-ARCHIVE.md', 'ARCHIVE.md'];
const WANTED = 60, TIMEOUT_MS = 60_000;
const read = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const ids = (text: string) => text.match(/(?<=\*\*Id:\*\* )\S+$/gm) ?? [];

if (process.argv[2] === '--rename') {
  const [at, way] = process.argv.slice(3), a = join(at, OLD), b = join(at, NEW);
  // If the test is stopped, this stops too.
  const end = Date.now() + 2 * TIMEOUT_MS;
  while (Date.now() < end && process.ppid !== 1) {
    const [isOld, isNew] = [existsSync(a), existsSync(b)];
    try { if (isOld && !(isNew && way === 'git mv')) renameSync(a, b); else if (isNew && !isOld) renameSync(b, a); } catch { /* it was renamed meanwhile */ }
    const next = performance.now() + Math.random() * 0.4;
    while (performance.now() < next);
  }
  process.exit(0);
}

const { appendCardToArchive } = await import(join(resolve(process.argv[2] ?? import.meta.dirname), 'archive-file.ts'));
let failed = 0;
for (const way of ['mv', 'git mv']) {
  const at = mkdtempSync(join(tmpdir(), 'wahss-race-')), a = join(at, OLD), b = join(at, NEW);
  writeFileSync(a, '# P\n\n## 2030-12\n\n### First\n- **Id:** first\n');
  const other = spawn(process.execPath, [import.meta.filename, '--rename', at, way], { stdio: 'ignore' });
  const archived = ['first'], answers: Record<string, number> = {};
  try {
    const end = Date.now() + TIMEOUT_MS;
    // Until enough cards are archived and enough are refused, however busy the computer is.
    while (Date.now() < end && !(archived.length > WANTED && (answers['file-changed'] ?? 0) + (answers['two-archives'] ?? 0) >= WANTED)) {
      const id = `c:${archived.length}`;
      let answer = 'archived';
      try { appendCardToArchive(join(at, 'PLAN.md'), 'P', `### Card\n- **Id:** ${id}\n`); archived.push(id); } catch (e) { answer = e.coded?.code ?? String(e); }
      answers[answer] = (answers[answer] ?? 0) + 1;
      if (answer === 'two-archives' && way === 'git mv') {
        other.kill('SIGSTOP');
        await new Promise(r => setTimeout(r, 20));
        if (existsSync(a) && existsSync(b)) {
          const there = new Set(ids(read(b)));
          const missing = read(a).split(/^(?=### )/m).filter(card => ids(card).some(i => !there.has(i)));
          writeFileSync(b, `${read(b)}\n${missing.join('\n')}`);
          rmSync(a);
        }
        other.kill('SIGCONT');
      }
    }
  } finally {
    const stopped = new Promise(r => other.on('close', r));
    other.kill('SIGKILL');
    await stopped;
  }
  const there = new Set(ids(read(a) + read(b)));
  const lost = archived.filter(id => !there.has(id));
  const isTried = archived.length > WANTED && Object.keys(answers).some(k => k !== 'archived');
  const isRight = lost.length === 0 && isTried && Object.keys(answers).every(k => ['archived', 'file-changed', 'two-archives'].includes(k));
  if (!isRight) failed++;
  console.log(`${isRight ? 'ok   ' : 'FAIL '} ${way}: ${lost.length} of ${archived.length} cards are gone${lost.includes('first') ? ', also the one that was there first' : ''}. Answers: ${JSON.stringify(answers)}`);
  rmSync(at, { recursive: true, force: true });
}
console.log(`\narchive-race-test: ${2 - failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
