// Tests the film on the website without drawing it again (npm run test:film): the files in site/film,
// the times on the page, and the commands, which are run again on a server of their own. It needs a
// built board (npm run build), but not ffmpeg.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parsePlan } from '../../server/parser.ts';
import { build, config } from '../../site/build.ts';
import { REPO, eq, finish } from '../browser-e2e/rig.ts';
import { publicDoc } from '../package/public-docs.ts';
import { bug, planText, report, startCoffeeTimer } from './coffee-timer.ts';
import { COMMANDS, COMMENT_AT, FADE, FILM, FPS, HEIGHT, NOW, SCENES, WIDTH, type FilmInfo } from './film.ts';

const mp4 = readFileSync(join(FILM, 'film.mp4')), png = readFileSync(join(FILM, 'still.png'));
const infoText = readFileSync(join(FILM, 'film.json'), 'utf8'), info: FilmInfo = JSON.parse(infoText);

// ── film.mp4 ────────────────────────────────────────────────────────────────
interface Mp4Box { type: string; from: number; to: number; }
function boxes(from = 0, to = mp4.length): Mp4Box[] {
  const found: Mp4Box[] = [];
  for (let at = from; at + 8 <= to;) {
    const size = mp4.readUInt32BE(at);
    if (size < 8) throw new Error(`film.mp4: a box of ${size} bytes at ${at}`);
    found.push({ type: mp4.toString('latin1', at + 4, at + 8), from: at + 8, to: at + size });
    at += size;
  }
  return found;
}
const inside = (parent: Mp4Box, ...path: string[]): Mp4Box => path.reduce((box, type) => {
  const found = boxes(box.from, box.to).find(b => b.type === type);
  if (!found) throw new Error(`film.mp4 has no ${type} in ${box.type}`);
  return found;
}, parent);

const top = boxes(), moov = top.find(b => b.type === 'moov')!;
const order = top.map(b => b.type).filter(t => t === 'moov' || t === 'mdat');
eq(order, ['moov', 'mdat'], 'the film can start before all of it is loaded');
const tracks = boxes(moov.from, moov.to).filter(b => b.type === 'trak');
eq(tracks.map(t => mp4.toString('latin1', inside(t, 'mdia', 'hdlr').from + 8, inside(t, 'mdia', 'hdlr').from + 12)), ['vide'], 'one track with pictures, and no sound');
const mdhd = inside(tracks[0], 'mdia', 'mdhd'), stbl = inside(tracks[0], 'mdia', 'minf', 'stbl'), stsd = inside(stbl, 'stsd'), stts = inside(stbl, 'stts');
const timescale = mp4.readUInt32BE(mdhd.from + 12), seconds = mp4.readUInt32BE(mdhd.from + 16) / timescale;
eq([seconds, seconds >= 30 && seconds <= 34], [info.seconds, true], 'the film is as long as film.json says, and 30 to 34 s');
eq([mp4.readUInt32BE(stts.from + 4), mp4.readUInt32BE(stts.from + 8), timescale / mp4.readUInt32BE(stts.from + 12)], [1, info.seconds * FPS, FPS], 'every frame is as long as the others, 30 in a second');
eq(mp4.toString('latin1', stsd.from + 12, stsd.from + 16), 'avc1', 'H.264');
const entry = stsd.from + 16;
eq([mp4.readUInt16BE(entry + 24), mp4.readUInt16BE(entry + 26)], [WIDTH, HEIGHT], 'the size of the film');
// The profile High has only 4:2:0 and 8 bits, which every browser can show.
const avcc = mp4.indexOf('avcC', stsd.from);
eq(mp4[avcc + 5], 100, 'the profile is High, so the pixels are yuv420p');
eq(mp4.length <= 5_000_000, true, `at most 5 MB (${(mp4.length / 1e6).toFixed(2)})`);
eq(createHash('sha256').update(mp4).digest('hex'), info.sha256, 'film.json is about this film');

// ── still.png ───────────────────────────────────────────────────────────────
eq([png.readUInt32BE(16), png.readUInt32BE(20)], [WIDTH, HEIGHT], 'the size of the still');
const chunks = new Set<string>();
for (let at = 8; at < png.length; at += 12 + png.readUInt32BE(at)) chunks.add(png.toString('latin1', at + 4, at + 8));
eq([...chunks].filter(c => /^(tEXt|zTXt|iTXt|eXIf|tIME)$/.test(c)), [], 'the still has no notes');

// ── The scenes ──────────────────────────────────────────────────────────────
const script = (scenes: { id: string; seconds: number; caption: string; }[]) => scenes.map(({ id, seconds, caption }) => ({ id, seconds, caption }));
eq(script(info.scenes), script(SCENES), 'the film is made from the script as it is now');
let next = 0;
for (const { id, start, seconds: length, caption, commands } of info.scenes) {
  eq(start, next, `${id}: begins where the one before it ends`);
  next = Math.round((start + length) * 10) / 10;
  // Two seconds, and one more for every four words. The comment does not count in the terminal, since
  // it is there to read in the next scene.
  for (const { text, at } of [{ text: caption, at: 0 }, ...commands.filter(c => !c.command.includes(report)).map(c => ({ text: c.command, at: c.at })), ...(id === 'read' ? [{ text: report, at: COMMENT_AT }] : [])]) {
    const shown = length - Math.max(start === 0 ? 0 : FADE, at), needed = 2 + text.split(' ').length / 4;
    eq(shown >= needed - 1e-9, true, `${id}: "${text}" can be read (${shown.toFixed(1)} s, needs ${needed.toFixed(1)})`);
  }
}
eq(next, info.seconds, 'the scenes fill the film');
eq(info.scenes.at(-1)!.seconds <= 4, true, 'the last picture stays for 4 s at most');

// ── The commands, run again ─────────────────────────────────────────────────
const timer = await startCoffeeTimer('film-test', NOW);
let plan: string;
try {
  eq(timer.plan(), planText, 'the film begins with site/coffee-timer.md');
  eq(COMMANDS.map(args => timer.wahss(...args)), info.runs, 'the commands in the film give the same answers now');
  plan = timer.plan();
} finally {
  await timer.stop();
}
const shown = info.scenes.flatMap(s => s.commands.map(c => c.command));
eq(shown.slice(0, -1), info.runs.map(r => r.command), 'the terminal in the film shows what was run, in order');
eq(readFileSync(publicDoc('README.md'), 'utf8').split('\n').includes(shown.at(-1)!), true, 'the last command is a line in the README');
const card = parsePlan(plan).columns.find(c => c.id === 'review')!.cards[0];
eq([card.title, card.raw.includes(`- **${NOW} code:** ${report}`)], [bug.title, true], 'the card is first in Review, with the comment');

// ── The page ────────────────────────────────────────────────────────────────
const out = mkdtempSync(join(tmpdir(), 'wahss-film-page-'));
try {
  build({ out, config, film: join(FILM, 'film.mp4') });
  const page = readFileSync(join(out, 'index.html'), 'utf8');
  const steps = page.split('<ol class="steps">')[1].split('</ol>')[0];
  const times = [...steps.matchAll(/<span class="number">(\d+):(\d\d)<\/span>/g)].map(m => Number(m[1]) * 60 + Number(m[2]));
  const begins = (id: string) => Math.floor(info.scenes.find(s => s.id === id)!.start);
  eq(times, ['file', 'agent', 'report', 'read', 'install'].map(begins), 'the times on the page are those of the film');
  eq([page.includes(`>${seconds} seconds, no sound.`), page.includes('not ready yet')], [true, false], 'the page says how long the film is');
} finally {
  rmSync(out, { recursive: true, force: true });
}

// ── Nothing private ─────────────────────────────────────────────────────────
const words = mp4.toString('latin1').match(/[\x20-\x7e]{8,}/g)!.join('\n');
const texts = { 'the plan': plan, 'film.json': infoText, 'the text in film.mp4': words };
for (const [name, text] of Object.entries(texts)) eq(text.match(/\/(Users|home|private|var)\/|\\Users\\/g), null, `${name}: no path of a computer`);
// A copy of the repository may have a check of its own.
const own = resolve(REPO, 'local/site-test.ts');
if (existsSync(own)) {
  const { check } = await import(own);
  for (const [name, text] of Object.entries(texts)) eq(check(text), [], `${name}: local/site-test.ts`);
}
process.exit(finish());
