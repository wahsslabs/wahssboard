// Makes the film on the website, from a real server and the made-up project Coffee timer.
//
//   npm run build && node tools/preview/film.ts      (npm run film)
//
// It writes site/film/film.mp4, still.png and film.json, and needs ffmpeg with libx264 in the PATH.
// `--keep DIR` also saves every frame that differs from the one before it.
//
//   1. record() runs real `wahss` commands and drags the card with the mouse. After each step it
//      takes stills of the board and reads PLAN.md.
//   2. film-page.html puts the stills, the lines of the file and the commands in the frame, and draws
//      one frame at a time. Frames that are the same are drawn once.
//   3. ffmpeg makes the frames into a film.
//
// The board itself moves a card in one step, and first after a few seconds. The film leaves out the
// wait and lets the card glide. The purple ring, the dashed box and the mouse pointer are added. The
// terminal shows the commands as they were run, but not what they answered: that is in film.json.
//
// When every frame is the same as last time, film.mp4 and still.png are left as they are.
/* global document, window, getComputedStyle, requestAnimationFrame -- page.evaluate callbacks run in the browser */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser, Page } from 'playwright';
import { REPO, loadChromium } from '../browser-e2e/rig.ts';
import { bug, planText, report, startCoffeeTimer, type Run } from './coffee-timer.ts';

export const FILM = resolve(REPO, 'site/film');
export const FPS = 30, WIDTH = 1920, HEIGHT = 1080;
/** The time that the server writes in the plan: that of the last comment in it. */
export const NOW = planText.match(/\d{4}-\d\d-\d\d \d\d:\d\d/g)!.sort().at(-1)!;
/** How long a scene takes to come in over the one before it. */
export const FADE = 0.3;
/** When the comment is there to read in the scene "read", in seconds from its start. */
export const COMMENT_AT = 0.4;
// A window of 640 px on the board, three times as large.
const SCALE = 3, WINDOW = 640;

// ── The script of the film ──────────────────────────────────────────────────
const slug = bug.title.toLowerCase().replace(/\W+/g, '-');
/** What the agent runs, in order. */
export const COMMANDS = [['move', slug, 'doing'], ['comment', slug, report], ['move', slug, 'review']];
// From the commands under Install in the README, and from package.json.
const INSTALL = 'npm install -g wahssboard';
const ADDRESS: string = JSON.parse(readFileSync(resolve(REPO, 'package.json'), 'utf8')).repository.url.replace(/^git\+https:\/\/|\.git$/g, '');

// `runs`: which of the commands stand in the terminal, and when they come, in seconds from the start.
export const SCENES = [
  { id: 'file', seconds: 4.5, caption: 'Your plan is a file. Here is the board.' },
  { id: 'agent', seconds: 3.6, caption: 'The agent takes a bug.', runs: [{ run: 0, at: 0 }] },
  { id: 'lines', seconds: 4.3, caption: 'Its lines move to Doing in the file.' },
  { id: 'report', seconds: 5.5, caption: 'It says what it did, and moves the card to Review.', runs: [{ run: 1, at: 0 }, { run: 2, at: 2.5 }] },
  { id: 'read', seconds: 6.4, caption: 'You read the comment, on your computer.' },
  { id: 'approve', seconds: 5.1, caption: 'You drag it to Done. The agent can do that too.' },
  { id: 'install', seconds: 3.6, caption: ADDRESS },
];
/** What film.json says about film.mp4. The website takes its times from here. */
export interface FilmInfo {
  seconds: number; sha256: string;
  /** Of all the frames and how they are made into a film. */
  frames: string;
  scenes: { id: string; start: number; seconds: number; caption: string; commands: { command: string; at: number; }[]; }[];
  runs: Run[];
}

// Four threads and no dates or versions: the same frames give the same file.
const ENCODE = [
  '-vf', 'scale=out_color_matrix=bt709:out_range=tv,format=yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
  '-c:v', 'libx264', '-profile:v', 'high', '-preset', 'slow', '-crf', '18', '-g', String(FPS * 4), '-threads', '4', '-an',
  '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:v', '+bitexact', '-movflags', '+faststart',
];
const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

// ── The stills ──────────────────────────────────────────────────────────────
interface Box { x: number; y: number; w: number; h: number; }
interface Move { before: string[]; empty: string; after: string; settled: string; x: number; y: number; step: number; from: Box; to: Box; }

const scaled = (b: Box): Box => ({ x: Math.round(b.x * SCALE), y: Math.round(b.y * SCALE), w: Math.round(b.w * SCALE), h: Math.round(b.h * SCALE) });
const nameOf = (columnId: string) => columnId[0].toUpperCase() + columnId.slice(1);
const card = (page: Page, title = bug.title) => page.locator('[data-fidelity="card"]', { hasText: title });
const column = (page: Page, id: string) => page.locator('[data-fidelity="column"]').filter({ has: page.getByText(nameOf(id), { exact: true }) });
async function box(locator: ReturnType<Page['locator']>): Promise<Box> {
  const b = await locator.boundingBox();
  if (!b) throw new Error(`no place on the screen: ${locator}`);
  return { x: b.x, y: b.y, w: b.width, h: b.height };
}

/** Runs the script against a new server. The stills go to `dir`. */
async function record(browser: Browser, dir: string) {
  const timer = await startCoffeeTimer('film', NOW);
  try {
    const ctx = await browser.newContext({ locale: 'en-US', viewport: { width: 1268, height: 480 }, deviceScaleFactor: SCALE, colorScheme: 'light' });
    const page = await ctx.newPage();
    const stills: Record<string, { file: string; width: number; }> = {};
    const shoot = async (name: string, clip?: Box) => {
      await page.screenshot({ path: join(dir, `${name}.png`), ...(clip ? { clip: { x: clip.x, y: clip.y, width: clip.w, height: clip.h } } : { animations: 'disabled' as const }) });
      stills[name] = { file: `${name}.png`, width: (clip?.w ?? page.viewportSize()!.width) * SCALE };
    };
    const open = async () => {
      await page.goto(timer.url);
      await card(page).waitFor();
      await page.evaluate(() => document.fonts.ready.then(() => null));
      await page.addStyleTag({ content: '*, *::before, *::after { caret-color: transparent !important; }' });
    };
    const runs: Run[] = [], plans = [timer.plan()];
    const run = async (args: string[]) => {
      runs.push(timer.wahss(...args));
      plans.push(timer.plan());
      await open();
    };

    await open();
    await shoot('start');
    const top = await page.locator('header').first().evaluate(el => el.getBoundingClientRect().bottom);
    // Where the grey behind the columns begins.
    const boardTop = (await box(column(page, 'backlog'))).y - 12;

    // Stills around a move, with the space left where the card was and with the new column empty.
    const around = async (from: string, to: string, before: string[], start: Box, name: string): Promise<Move> => {
      await shoot(`${name}-settled`);
      const end = await box(card(page));
      const step = end.h + 12;
      await column(page, from).locator('[data-fidelity="card"]').first().evaluate((el, px) => { el.style.marginTop = `${px}px`; }, step);
      await shoot(`${name}-after`);
      const hide = (on: boolean) => column(page, to).locator('[data-fidelity="card"]').evaluateAll((els, off) => { for (const el of els as HTMLElement[]) el.style.visibility = off ? 'hidden' : ''; }, on);
      await hide(true);
      await shoot(`${name}-empty`);
      await hide(false);
      const x = (await box(column(page, from))).x - 12;
      const inside = (b: Box) => scaled({ ...b, x: b.x - x, y: b.y - boardTop });
      return { before, empty: `${name}-empty`, after: `${name}-after`, settled: `${name}-settled`, x: x * SCALE, y: Math.round(boardTop * SCALE), step: Math.round(step * SCALE), from: inside(start), to: inside(end) };
    };

    const inBacklog = await box(card(page));
    await run(COMMANDS[0]);
    const inDoing = await box(card(page));
    const toDoing = await around('backlog', 'doing', ['start'], inBacklog, 'doing');
    await run(COMMANDS[1]);
    await shoot('commented');
    await run(COMMANDS[2]);
    const toReview = await around('doing', 'review', ['doing-settled', 'commented'], inDoing, 'review');

    // The human's part is not put together from pieces: the ring is a style on the real card.
    await page.setViewportSize({ width: 1268, height: 454 });
    await open();
    const ring = (selector: string) => page.evaluate(([where, title]) => {
      for (const el of document.querySelectorAll<HTMLElement>('[data-fidelity="card"], .card-drag-overlay')) {
        const on = el.matches(where) && el.textContent!.includes(title);
        el.style.outline = on ? '2px solid var(--accent)' : '';
        el.style.outlineOffset = on ? '1px' : '';
      }
    }, [selector, bug.title]);
    const left = 1268 - WINDOW;
    await ring('[data-fidelity="card"]');
    await shoot('review');
    const readAt = await box(card(page));
    await card(page).click();
    const panel = page.locator('[data-fidelity="panel"]');
    await panel.getByText(report).waitFor();
    // Down to the comments. The panel is a real one, so the fields above them are there too.
    await panel.locator('.body').evaluate(el => {
      const heading = [...el.querySelectorAll('h3, h4, span, div')].find(e => e.textContent!.trim().startsWith('Comments') && e.getBoundingClientRect().height < 40)!;
      el.scrollTop += heading.getBoundingClientRect().top - el.getBoundingClientRect().top - 12;
    });
    await page.mouse.move(5, 300);
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); return Promise.all(document.getAnimations().map(a => a.finished.catch(() => null))).then(() => null); });
    await shoot('panel');
    const cursor = { x: (readAt.x + 200 - left) * SCALE, y: (readAt.y + 50) * SCALE };

    await page.setViewportSize({ width: 1268, height: 700 });
    await open();
    await ring('[data-fidelity="card"]');
    const clip = { x: left, y: boardTop, w: WINDOW, h: 928 / SCALE };
    const shots: string[] = [], points: { x: number; y: number; }[] = [];
    const frame = async (x: number, y: number) => {
      shots.push(`drag-${String(shots.length).padStart(2, '0')}`);
      points.push({ x: (x - left) * SCALE, y: (y - boardTop) * SCALE });
      await shoot(shots.at(-1)!, clip);
    };
    // The movements of the board itself go one frame at a time, so that they are the same every time.
    const tick = () => page.evaluate(async ms => {
      const next = () => new Promise(r => requestAnimationFrame(r));
      await next(); await next();
      const seen: Map<Animation, number> = (window as any).seen ??= new Map();
      for (const a of document.getAnimations()) {
        const time = (seen.get(a) ?? 0) + ms;
        seen.set(a, time);
        if (time >= Number(a.effect!.getComputedTiming().endTime)) a.finish(); else { a.pause(); a.currentTime = time; }
      }
      await next();
    }, 1000 / FPS);
    const start = await box(card(page)), target = await box(column(page, 'done').locator('[data-fidelity="card"]').first());
    const from = { x: start.x + 200, y: start.y + 50 }, to = { x: target.x + 200, y: target.y + 26 };
    await frame(from.x, from.y);
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    const steps = Math.round(1.1 * FPS);
    for (let i = 1; i <= steps + 8; i++) {
      const p = Math.min(1, i / steps), eased = p < 0.5 ? 4 * p ** 3 : 1 - (2 - 2 * p) ** 3 / 2;
      const x = from.x + (to.x - from.x) * eased, y = from.y + (to.y - from.y) * eased;
      await page.mouse.move(x, y);
      await tick();
      await ring('.card-drag-overlay');
      await frame(x, y);
    }
    await page.mouse.up();
    const deadline = Date.now() + 15_000;
    while (!/## Done\n\n### (.+)/.exec(timer.plan())?.[1].includes(bug.title)) {
      if (Date.now() > deadline) throw new Error('the card did not get to the top of Done');
      await new Promise(r => setTimeout(r, 50));
    }
    plans.push(timer.plan());
    await open();
    await page.mouse.move(5, 5);
    await ring('[data-fidelity="card"]');
    await frame(to.x, to.y);
    return {
      runs, plans, stills, moves: [toDoing, toReview], read: { x: left * SCALE, cursor }, drag: { shots, points },
      headerHeight: Math.round(top * SCALE), boardTop: Math.round(boardTop * SCALE), card: scaled(inBacklog),
      colours: await page.evaluate(() => {
        document.documentElement.dataset.theme = 'dark';
        const style = getComputedStyle(document.documentElement);
        return { background: style.getPropertyValue('--card'), ink: style.getPropertyValue('--ink') };
      }),
    };
  } finally {
    await timer.stop();
  }
}

/** The lines of the file around the bug: where it was, on the way to Doing, and after it there. */
function fileLines(before: string, after: string) {
  const block = (plan: string) => { const lines = plan.split('\n'), i = lines.indexOf(`### ${bug.title}`); return { lines, i, end: lines.indexOf('', i) }; };
  const a = block(before), b = block(after);
  const above = a.lines.slice(a.lines.indexOf('## Backlog'), a.i), old = a.lines.slice(a.i, a.end);
  const between = b.lines.slice(b.lines.indexOf('## Backlog') + above.length, b.i);
  return { above, between, marked: b.lines.slice(b.i, b.end).map(text => ({ text, isNew: !old.includes(text) })), below: b.lines.slice(b.end + 1, b.end + 14) };
}

// ── The film ────────────────────────────────────────────────────────────────
async function make(keep?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'wahss-film-'));
  const browsers: Browser[] = [];
  try {
    const chromium = await loadChromium();
    const launch = async () => { const b = await chromium.launch(); browsers.push(b); return b; };
    const first = await launch();
    const got = await record(first, dir);

    let start = 0;
    const scenes: FilmInfo['scenes'] = SCENES.map(({ id, seconds, caption, runs = [] }) => {
      const scene = { id, start, seconds, caption, commands: runs.map(r => ({ command: got.runs[r.run].command, at: r.at })) };
      if (id === 'install') scene.commands.push({ command: INSTALL, at: 0 });
      start = Math.round((start + seconds) * 10) / 10;
      return scene;
    });
    const seconds = start;
    cpSync(resolve(REPO, 'dist/assets'), join(dir, 'assets'), { recursive: true });
    const css = readdirSync(join(dir, 'assets')).find(f => /^index-.*\.css$/.test(f));
    const data = {
      scenes, fps: FPS, fade: FADE, commentAt: COMMENT_AT, stills: got.stills, moves: got.moves, read: got.read, drag: got.drag,
      file: { ...fileLines(got.plans[0], got.plans[1]), headerHeight: got.headerHeight, boardTop: got.boardTop, card: got.card },
      logo: readFileSync(resolve(REPO, 'public/logo-mark.svg'), 'utf8'),
    };
    const fill: Record<string, string> = { css: `assets/${css}`, termBg: got.colours.background, termInk: got.colours.ink, data: JSON.stringify(data).replace(/</g, '\\u003c') };
    writeFileSync(join(dir, 'film.html'), readFileSync(join(import.meta.dirname, 'film-page.html'), 'utf8').replace(/\{\{(\w+)\}\}/g, (_, name) => fill[name]));

    const openFilm = async (browser: Browser) => {
      const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1, colorScheme: 'light' });
      page.on('pageerror', e => { throw e; });
      await page.goto(pathToFileURL(join(dir, 'film.html')).href);
      await page.evaluate(() => (window as any).ready());
      return page;
    };
    const states: string[] = await (await openFilm(first)).evaluate(n => Array.from({ length: n }, (_, i) => (window as any).draw(i)), Math.round(seconds * FPS));
    // The first frame with each look.
    const looks = new Map<string, number>();
    states.forEach((state, i) => { if (!looks.has(state)) looks.set(state, i); });
    const unique = [...looks.values()], drawn = join(dir, 'drawn');
    mkdirSync(drawn);
    const name = (i: number) => `${String(i).padStart(5, '0')}.png`;
    // Three browsers, each with frames of its own. The edge of something that moves depends a little on
    // what the browser drew before it, so the order is the same every time.
    const work = async (p: Page, turn: number) => {
      for (const i of unique.filter((_, n) => n % 3 === turn)) {
        await p.evaluate(n => { (window as any).draw(n); }, i);
        await p.screenshot({ path: join(drawn, name(i)) });
      }
    };
    await Promise.all([0, 1, 2].map(async turn => work(await openFilm(await launch()), turn)));
    await first.close();
    mkdirSync(join(dir, 'frames'));
    states.forEach((state, i) => linkSync(join(drawn, name(looks.get(state)!)), join(dir, 'frames', name(i))));

    mkdirSync(FILM, { recursive: true });
    const film = join(FILM, 'film.mp4'), json = join(FILM, 'film.json'), still = join(FILM, 'still.png');
    // The card has moved to Doing, and the command is above it.
    const agent = scenes.find(s => s.id === 'agent')!, stillFrame = Math.round((agent.start + agent.seconds - 1) * FPS);
    const hashes = new Map(unique.map(i => [i, sha256(readFileSync(join(drawn, name(i))))]));
    const frames = sha256([...ENCODE, stillFrame, ...states.map(state => hashes.get(looks.get(state)!))].join('\n'));
    const old: Partial<FilmInfo> = existsSync(json) ? JSON.parse(readFileSync(json, 'utf8')) : {};
    const same = old.frames === frames && existsSync(still) && existsSync(film) && sha256(readFileSync(film)) === old.sha256;
    if (!same) {
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-framerate', String(FPS), '-i', join(dir, 'frames/%05d.png'), ...ENCODE, film], { stdio: 'inherit' });
      cpSync(join(dir, 'frames', name(stillFrame)), still);
    }
    const bytes = readFileSync(film);
    const info: FilmInfo = { seconds, sha256: sha256(bytes), frames, scenes, runs: got.runs };
    writeFileSync(json, `${JSON.stringify(info, null, 2)}\n`);
    if (keep) {
      cpSync(drawn, keep, { recursive: true });
      got.plans.forEach((plan, i) => writeFileSync(join(keep, `plan-${i}.md`), plan));
    }
    console.log(`✓ ${film}: ${seconds} s, ${(bytes.length / 1e6).toFixed(2)} MB, ${looks.size} of ${states.length} frames drawn${same ? '. Nothing has changed, so the film is left as it is' : ''}`);
  } finally {
    await Promise.all(browsers.map(b => b.close()));
    rmSync(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch {
    console.error('ffmpeg is missing. On macOS: brew install ffmpeg');
    process.exit(1);
  }
  const i = process.argv.indexOf('--keep');
  await make(i > 0 ? process.argv[i + 1] : undefined);
}
