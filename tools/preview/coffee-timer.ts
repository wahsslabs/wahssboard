// The made-up project Coffee timer (site/coffee-timer.md), on a server of its own. The pictures in
// the README, the website and the film all show this plan.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parsePlan } from '../../server/parser.ts';
import { REPO, codeCopy, startRig } from '../browser-e2e/rig.ts';

export const planText = readFileSync(resolve(REPO, 'site/coffee-timer.md'), 'utf8');
export const project = planText.split('\n')[0].replace(/^# /, '');
/** The bug that the agent works on: the first card in Backlog. */
export const bug = parsePlan(planText).columns[0].cards[0];
/** What the agent writes on it. */
export const report = 'It now follows the clock. Look at the display when the phone wakes. Does it jump?';

/** One `wahss` command as it is typed, and what it printed. */
export interface Run { command: string; output: string; }

/** Starts the server. With `now` ("2026-12-25 09:41"), it writes that time in the plan. */
export async function startCoffeeTimer(prefix: string, now?: string) {
  const code = codeCopy(prefix);
  const before = process.env.NODE_OPTIONS;
  // Only `new Date()`, which is what the server writes in the plan. Waits and locks use Date.now().
  if (now) {
    const clock = `const Real = Date; globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(${JSON.stringify(`${now.replace(' ', 'T')}:00`)}); } };`;
    process.env.NODE_OPTIONS = `--import=data:text/javascript,${encodeURIComponent(clock)}`;
  }
  let rig: Awaited<ReturnType<typeof startRig>>;
  try {
    rig = await startRig({ prefix, projectName: project, planText, serverPath: code.serverPath });
  } catch (e) {
    code.remove();
    throw e;
  } finally {
    if (before === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = before;
  }
  return {
    url: rig.url,
    plan: () => readFileSync(rig.planPath, 'utf8'),
    /** Runs the command as an agent does, in the folder of the project. */
    wahss(...args: string[]): Run {
      const output = execFileSync('node', [resolve(REPO, 'bin/wahss.ts'), ...args], {
        cwd: resolve(rig.planPath, '..'), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, WAHSS_URL: rig.url, WAHSS_CONFIG: resolve(rig.dir, 'config.json'), WAHSS_STATE_DIR: resolve(rig.dir, 'logs'), WAHSS_LOCK_FILE: resolve(rig.dir, 'lock.json'), CLAUDECODE: '1' },
      }).trimEnd();
      return { command: `wahss ${args.map(a => (/[^\w-]/.test(a) ? `"${a}"` : a)).join(' ')}`, output };
    },
    async stop() { await rig.stop(); code.remove(); },
  };
}
