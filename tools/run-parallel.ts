// Runs test files at the same time, and fails if any of them does. For `npm run test:heavy`.
//
//   node tools/run-parallel.ts FILE...
//
// Every file must be independent of the others: servers on ports that the system chooses, and
// writes only in temporary folders of its own. The limit is low so that other work on the
// computer does not slow down. The output is held until a file is done, or the lines would mix.
// All files run to the end, so that one run shows all errors.
import { spawn } from 'node:child_process';

const LIMIT = 3;
const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('run-parallel: no files given');
  process.exit(2);
}

function run(file: string): Promise<{ file: string; ok: boolean; outcome: string; }> {
  return new Promise(done => {
    const start = Date.now();
    const out: Buffer[] = [];
    const child = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', d => out.push(d));
    child.stderr.on('data', d => out.push(d));
    child.on('error', e => out.push(Buffer.from(String(e))));
    child.on('close', (code, signal) => {
      const s = ((Date.now() - start) / 1000).toFixed(0);
      // `code` is null when a signal ended the process. That is a failure too.
      const outcome = code === 0 ? `passed, ${s} s` : `FAILED (${signal ?? `exit ${code}`}), ${s} s`;
      process.stdout.write(`\n── ${file} ──\n${Buffer.concat(out).toString()}`);
      done({ file, ok: code === 0, outcome });
    });
  });
}

const queue = [...files];
const results: Awaited<ReturnType<typeof run>>[] = [];
await Promise.all(Array.from({ length: LIMIT }, async () => {
  for (let file = queue.shift(); file; file = queue.shift()) results.push(await run(file));
}));

console.log('\n── Summary ──');
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.file}: ${r.outcome}`);
process.exitCode = results.length === files.length && results.every(r => r.ok) ? 0 : 1;
