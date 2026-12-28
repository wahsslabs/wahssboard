// A server to try the board with: made-up projects in a temporary folder.
//
//   PORT=5010 node tools/preview/start.ts
//
// Both variables are needed to keep away from real data: WAHSS_CONFIG points to the made-up
// projects, and WAHSS_STATE_DIR to a state folder of its own. With only one of them the server
// would still touch the real one.
//
// The server runs in this process, so nothing is left on the port when it is killed. The folder
// is removed at a normal exit.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER = resolve(REPO, 'server/index.ts');
const PORT = process.env.PORT || '5010';
if (PORT === '5004') {
  console.error('preview: port 5004 belongs to the real server. Choose another.');
  process.exit(1);
}

// With an id: the server refuses a new title for a card without one.
function card(title: string, { type = 'task', value, size, assigned, planned, completed, text = 'A made-up card.' }: { type?: string; value?: string; size?: string; assigned?: string; planned?: string; completed?: string; text?: string; } = {}) {
  return [
    `### ${title}`, text,
    `- **Type:** ${type}`,
    ...(value ? [`- **Value:** ${value}`] : []),
    ...(size ? [`- **Size:** ${size}`] : []),
    ...(assigned ? [`- **Assigned:** ${assigned}`] : []),
    '- **Added:** 2026-11-01',
    ...(planned ? [`- **Planned:** ${planned}`] : []),
    ...(completed ? [`- **Completed:** ${completed}`] : []),
    `- **Id:** ${randomUUID()}`, '',
  ];
}
const heading = (title: string) => [`### ${title}`, `- **Id:** ${randomUUID()}`, ''];

function plan(name: string, extraDone = 0) {
  return [
    `# ${name} – Plan`, '', '---', '',
    '## Backlog', '',
    ...card('A story with a high value', { type: 'story', value: 'high', size: 'M', assigned: 'code', planned: '2026-12-15' }),
    ...card('A bug', { type: 'bug', value: 'medium', size: 'S', assigned: 'human' }),
    ...heading('A section with cards'),
    ...card('Something to discuss', { type: 'discuss', value: 'low', size: 'XS', assigned: 'human' }),
    ...card('Something to design', { type: 'design' }),
    ...heading('An empty section'),
    '## Doing', '',
    ...card('Going on now', { type: 'story', size: 'L', assigned: 'code' }),
    '## Review', '',
    ...card('Waiting for a review', { assigned: 'human', planned: '2026-12-05' }),
    '## Done', '',
    ...Array.from({ length: 4 + extraDone }, (_, i) => card(`Finished card ${i + 1}`, { completed: '2026-11-20' })).flat(),
  ].join('\n') + '\n';
}

const dir = mkdtempSync(resolve(tmpdir(), 'wahssboard-preview-'));
const projects = [
  // More cards in Done than it keeps by default, so that the line about it is shown.
  { name: 'First project', color: '#06d6a0', text: plan('First project', 8) },
  { name: 'Second project', color: '#ff6b6b', text: plan('Second project') },
].map(p => {
  const projDir = resolve(dir, p.name);
  mkdirSync(projDir, { recursive: true });
  const path = resolve(projDir, 'PLAN.md');
  writeFileSync(path, p.text, 'utf8');
  return { name: p.name, path, color: p.color };
});
const configPath = resolve(dir, 'config.json');
writeFileSync(configPath, JSON.stringify({ projects }), 'utf8');

console.log(`preview: made-up projects in ${dir}`);
process.env.PORT = PORT;
process.env.WAHSS_CONFIG = configPath;
process.env.WAHSS_STATE_DIR = resolve(dir, 'logs');
process.env.XPC_SERVICE_NAME = '';
process.on('exit', () => { rmSync(dir, { recursive: true, force: true }); });
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => process.exit(0));
await import(SERVER);
