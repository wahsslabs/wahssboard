// Takes the pictures in the README, from a real server and a made-up project.
//
//   npm run build && node tools/preview/pictures.ts docs/images
//
// The board, the file and the output of `wahss` in the pictures are all real: nothing is drawn
// by hand, so the pictures can be taken again after a change.
/* global document -- page.evaluate callbacks run in the browser */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { REPO, codeCopy, finish, loadChromium, startRig } from '../browser-e2e/rig.ts';

const out = process.argv[2];
if (!out) { console.error('Usage: node tools/preview/pictures.ts FOLDER'); process.exit(2); }
mkdirSync(out, { recursive: true });

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
type Card = { type?: string; value?: string; size?: string; assigned?: string; planned?: string; started?: string; completed?: string; comments?: string[] };
const ids: Record<string, string> = {};
function card(title: string, text: string, f: Card = {}) {
  ids[title] = randomUUID();
  const field = (name: string, v?: string) => (v ? [`- **${name}:** ${v}`] : []);
  return [
    `### ${title}`, text,
    ...field('Type', f.type ?? 'story'), ...field('Value', f.value), ...field('Size', f.size), ...field('Assigned', f.assigned),
    ...field('Added', day(-9)), ...field('Planned', f.planned), ...field('Started', f.started), ...field('Completed', f.completed),
    `- **Id:** ${ids[title]}`, ...(f.comments ?? []), '',
  ];
}
const comment = (when: string, who: string, text: string) => `> - **${when} ${who}:** ${text}`;
const heading = (title: string) => [`### ${title}`, `- **Id:** ${randomUUID()}`, ''];

const plan = [
  '# Coffee timer', '',
  '## Backlog', '',
  ...card('Export to CSV', 'All brews in a file, in the same order as in the list.', { value: 'high', size: 'M', assigned: 'code' }),
  ...card('The timer drifts when the phone sleeps', 'Four seconds slow after three minutes.', { type: 'bug', value: 'high', size: 'S', assigned: 'code' }),
  ...heading('Later this winter'),
  ...card('Share a recipe with a link', 'The link holds the whole recipe, so no account is needed.', { value: 'medium', size: 'L' }),
  ...card('Pick an icon for the app', 'Three sketches to choose from.', { type: 'task', value: 'low', size: 'XS', assigned: 'human' }),
  '## Doing', '',
  ...card('Remember the last recipe', [
    'The app opens with the recipe that was used last.',
    '', '- [x] save the recipe when the timer starts', '- [x] load it when the app opens', '- [ ] a test for the first start, without a saved recipe',
  ].join('\n'), {
    value: 'high', size: 'M', assigned: 'code', started: day(-1),
    comments: [
      comment(`${day(0)} 09:41`, 'code', 'Loading works. The test for the first start is left.'),
      comment(`${day(0)} 09:12`, 'human', 'Keep the grind setting too, not only the time.'),
      comment(`${day(-1)} 16:30`, 'code', 'Started. The recipe is saved as JSON next to the settings.'),
    ],
  }),
  '## Review', '',
  ...card('A sound when the brew is done', 'Look at: Settings, Sound. Is it loud enough next to a kettle?', { value: 'medium', size: 'S', assigned: 'human', started: day(-3) }),
  '## Done', '',
  ...card('Dark mode', 'Follows the phone.', { value: 'medium', size: 'S', assigned: 'code', completed: day(-2) }),
  ...card('Start and pause with the space bar', 'Also when a button has focus.', { value: 'low', size: 'XS', assigned: 'code', completed: day(-4) }),
].join('\n') + '\n';

const code = codeCopy('pictures');
const rig = await startRig({ prefix: 'pictures', projectName: 'Coffee timer', planText: plan, serverPath: code.serverPath });
const browser = await (await loadChromium()).launch();
const wahss = (...args: string[]) => execFileSync('node', [resolve(REPO, 'bin/wahss.ts'), ...args, '--project', 'Coffee timer'], {
  encoding: 'utf8', env: { ...process.env, WAHSS_URL: rig.url, WAHSS_CONFIG: resolve(rig.dir, 'config.json'), WAHSS_STATE_DIR: resolve(rig.dir, 'logs'), CLAUDECODE: '1' },
}).trimEnd();
const escape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

// Text on the left and a picture of the board on the right.
async function sideBySide(name: string, title: string, text: string, board: Buffer, boardWidth: number) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 800 }, deviceScaleFactor: 2 });
  await page.setContent(`<!DOCTYPE html><body style="margin:0;padding:24px;display:flex;gap:24px;align-items:stretch;background:#e9e6df;box-sizing:border-box;width:1440px">
    <div style="flex:1;min-width:0;background:#1f2430;border-radius:10px;overflow:hidden">
      <div style="font:600 13px system-ui;color:#aab2c5;padding:10px 16px;border-bottom:1px solid #343b4d">${escape(title)}</div>
      <pre style="margin:0;padding:14px 16px;font:12.5px/1.55 ui-monospace,Menlo,monospace;color:#e6e9f0;white-space:pre-wrap;overflow-wrap:anywhere">${text}</pre>
    </div>
    <img style="width:${boardWidth}px;border-radius:10px;align-self:flex-start" src="data:image/png;base64,${board.toString('base64')}"></body>`);
  await page.locator('body').screenshot({ path: resolve(out, name) });
  await page.close();
}

try {
  const ctx = await browser.newContext({ locale: 'en-US', viewport: { width: 1440, height: 800 }, deviceScaleFactor: 2, colorScheme: 'light' });
  const open = async (width: number, height: number) => {
    const page = await ctx.newPage();
    await page.setViewportSize({ width, height });
    await page.goto(rig.url);
    await page.getByText('Export to CSV').first().waitFor();
    await page.evaluate(() => document.fonts.ready.then(() => null));
    return page;
  };

  const page = await open(1264, 600);
  await page.screenshot({ path: resolve(out, 'board.png') });

  // High enough for the checklist and the comments.
  await page.setViewportSize({ width: 1264, height: 1190 });
  await page.getByText('Remember the last recipe').first().click();
  const panel = page.locator('[data-fidelity="panel"]');
  await panel.waitFor();
  await page.waitForTimeout(400);
  await panel.screenshot({ path: resolve(out, 'card.png') });
  await page.close();

  const narrow = await open(1264, 760);
  const file = readFileSync(rig.planPath, 'utf8').split('\n').slice(0, 24).join('\n');
  await sideBySide('file-and-board.png', 'PLAN.md', escape(file), await narrow.screenshot(), 800);

  // What an agent does: takes a card, tells how it went and leaves it for a look.
  const id = ids['The timer drifts when the phone sleeps'];
  const steps = [
    ['move', id, 'doing'],
    ['comment', id, 'The timer counted ticks. It now compares with the clock: 0.0 s off after ten minutes.'],
    ['move', id, 'done'],
  ];
  const log = steps.map(args => {
    const typed = args.map(a => (/[^\w-]/.test(a) ? `"${a}"` : a)).join(' ');
    return `<span style="color:#8fd19e">$ wahss ${escape(typed)}</span>\n${escape(wahss(...args))}`;
  }).join('\n\n');
  await narrow.reload();
  await narrow.getByText('Export to CSV').first().waitFor();
  await sideBySide('agent.png', 'The agent, in a terminal', log, await narrow.screenshot(), 800);
} finally {
  await browser.close();
  await rig.stop();
  code.remove();
}
process.exit(finish());
