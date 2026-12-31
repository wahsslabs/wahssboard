// Tests the website in a browser (npm run test:site). It is not part of `npm test`.
//
// The site is built twice in the temp folder: as config.json says, and with the film, the visit
// count and the sponsor link turned on. Umami is never called: the browser gets a stand-in for its
// script, which sends one event the way the real one does.
//
// `--pictures DIR` also saves a picture of the front page in each theme, on a computer and a phone.
/* global document, window, getComputedStyle, NodeFilter, localStorage, sessionStorage, indexedDB, caches, navigator -- page.evaluate callbacks run in the browser */
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { extname, join, posix, resolve } from 'node:path';
import type { Page } from 'playwright';
import { eq, finish, loadChromium, until } from '../tools/browser-e2e/rig.ts';
import { publicDoc } from '../tools/package/public-docs.ts';
import { parsePlan } from '../server/parser.ts';
import { PAGES, build, config, film, planText, repo } from './build.ts';

const ROOT = resolve(import.meta.dirname, '..');
const WIDTHS = [360, 390, 560, 768, 860, 1280];
const THEMES = ['light', 'dark'] as const;
const UMAMI_ID = '00000000-0000-4000-8000-000000000000';
const pictures = process.argv[process.argv.indexOf('--pictures') + 1];

const temp = mkdtempSync(join(tmpdir(), 'wahss-site-'));
const folder = (name: string) => join(temp, name, 'wahssboard');
const stub = join(temp, 'film.mp4');
writeFileSync(stub, 'not a film');
// Each site is in a folder of its own on the test server.
const urlOf = (site: string) => `https://example.com/${site}/wahssboard/`;
build({ out: folder('now'), config: { ...config, url: urlOf('now') }, film });
build({ out: folder('all-on'), film: stub, config: { ...config, url: urlOf('all-on'), umamiWebsiteId: UMAMI_ID, umamiRetention: 'two years', sponsorUrl: 'https://github.com/sponsors/example' } });
build({ out: folder('off'), film: null, config: { ...config, url: urlOf('off'), umamiWebsiteId: '', sponsorUrl: '' } });
const html = (site: string, page: string) => readFileSync(join(folder(site), page), 'utf8');

// ── The files ───────────────────────────────────────────────────────────────
const all = readdirSync(folder('all-on'), { recursive: true, encoding: 'utf8' });
const text = (s: string) => s.replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
let inside = 0;
for (const site of ['now', 'all-on', 'off']) {
  for (const page of PAGES) {
    const source = html(site, page);
    for (const [, target] of source.matchAll(/\s(?:href|src|poster)="([^"]*)"/g)) {
      if (target.startsWith(`${repo}/blob/main/`)) {
        const file = target.slice(`${repo}/blob/main/`.length);
        eq(existsSync(file === 'LICENSE' ? join(ROOT, file) : publicDoc(file)), true, `${page}: the link to ${file} in the repository leads to a file`);
        continue;
      }
      if (/^https:/.test(target)) continue;
      inside++;
      let [path, anchor] = target.split('#') as [string, string | undefined];
      // 404.html is shown at any address, so its links start at the site.
      if (page === '404.html' && path) {
        eq(path.startsWith(`/${site}/wahssboard/`), true, `${site}/${page}: the link ${target} starts at the site`);
        path = path.replace(`/${site}/wahssboard/`, '');
      }
      eq(/^[/\\]|^\w+:/.test(path), false, `${site}/${page}: the link ${target} is relative`);
      const file = path || page;
      eq(existsSync(join(folder(site), file)), true, `${site}/${page}: the link ${target} leads to a file`);
      if (anchor !== undefined && existsSync(join(folder(site), file))) eq(html(site, file).includes(` id="${anchor}"`), true, `${site}/${page}: the link ${target} leads to a place on the page`);
    }
    eq(source.match(/<!--|style="|<script>| on\w+="/g), null, `${site}/${page}: no comments, and nothing that the policy stops`);
  }
}
eq(inside > 30, true, 'CONTROL the links are found');

// What must have a whole address.
const shared = readFileSync(join(folder('now'), 'share.png'));
eq([shared.toString('latin1', 1, 4), shared.readUInt32BE(16), shared.readUInt32BE(20)], ['PNG', 1200, 630], 'the picture for shared links has the size that the pages say');
for (const page of PAGES) {
  const of = (name: string) => html('now', page).match(new RegExp(`property="${name}" content="([^"]*)"`))?.[1];
  eq([of('og:url'), of('og:image')], [`${urlOf('now')}${page === 'index.html' ? '' : page}`, `${urlOf('now')}share.png`], `${page}: the addresses for shared links`);
  eq(text(html('now', page)).includes(`© 2026 ${config.company.legalName}`), true, `${page}: the copyright line`);
}
const file = (name: string) => readFileSync(join(folder('now'), name), 'utf8');
eq([...file('sitemap.xml').matchAll(/<loc>(.*?)<\/loc>/g)].map(m => m[1]), ['', 'privacy.html', 'accessibility.html'].map(p => urlOf('now') + p), 'the sitemap has every page but the 404');
// For search engines and agents.
for (const page of PAGES) {
  const canonical = html('now', page).match(/<link rel="canonical" href="([^"]*)">/)?.[1];
  eq([canonical, html('now', page).includes('content="noindex"')], page === '404.html' ? [undefined, true] : [`${urlOf('now')}${page === 'index.html' ? '' : page}`, false], `${page}: the address for search engines`);
}
const about = JSON.parse(html('now', 'index.html').match(/<script type="application\/ld\+json">(.*?)<\/script>/)![1]);
eq([about['@type'], about.name, about.url, about.offers.price, about.sameAs], ['SoftwareApplication', 'Wahssboard', urlOf('now'), '0', repo], 'the front page says what the program is');
const llms = file('llms.txt');
eq([llms.startsWith('# Wahssboard\n\n> '), /\{\{/.test(llms)], [true, false], 'llms.txt begins with the name and a summary');
const raw = `${repo.replace('github.com', 'raw.githubusercontent.com')}/main/`;
const docs = [...llms.matchAll(/\]\((https:[^)]*)\)/g)].map(m => m[1]).filter(u => u !== repo);
eq(docs.length > 8, true, 'CONTROL the links in llms.txt are found');
for (const u of docs) eq(u.startsWith(raw) && existsSync(publicDoc(u.slice(raw.length))), true, `llms.txt: ${u.slice(raw.length)} is in the repository`);
eq(file('robots.txt').includes(`Sitemap: ${urlOf('now')}sitemap.xml`), true, 'robots.txt says where the sitemap is');
eq([/^[0-9a-f]{32}$/.test(config.indexNowKey), file(`${config.indexNowKey}.txt`)], [true, config.indexNowKey], 'the key for IndexNow is in a file with its name');

// Another server can only be named in a link, unless the visits are counted.
const loads = (source: string) => [...source.matchAll(/<(?!a\s|link rel="canonical")\w+[^>]*\s(?:href|src|poster)="(https?:[^"]*)"/g)].map(m => m[1]);
for (const page of PAGES) {
  eq([loads(html('off', page)), /umami/i.test(html('off', page))], [[], false], `${page}: without an id, nothing about Umami and nothing from another server`);
  eq(loads(html('all-on', page)), ['https://cloud.umami.is/script.js'], `${page}: with an id, only the script of Umami`);
}
eq([/github\.com\/sponsors/.test(html('off', 'index.html')), html('all-on', 'index.html').includes('href="https://github.com/sponsors/example"')], [false, true], 'the sponsor link is only there with an address');
eq([/<video|film\.js|Play the film/.test(html('off', 'index.html')), html('all-on', 'index.html').includes('<source src="film/film.mp4"')], [false, true], 'the player is only there with a film');
const refuses = (change: object) => { try { build({ out: join(temp, 'refused'), film: null, config: { ...config, ...change } }); return false; } catch { return true; } };
const counted = { umamiWebsiteId: UMAMI_ID, umamiRetention: 'two years' };
eq(refuses(counted), false, 'CONTROL a right id with a time is built');
eq(refuses({ ...counted, umamiWebsiteId: `${UMAMI_ID}"` }), true, 'an id with something after it stops the build');
eq(refuses({ ...counted, umamiRetention: ' ' }), true, 'an id without umamiRetention stops the build');
eq(refuses({ url: 'https://example.com' }), true, 'an address without / at the end stops the build');
eq(refuses({ sponsorUrl: 'https://example.com' }), true, 'a wrong sponsor address stops the build');
for (const site of ['now', 'all-on', 'off']) for (const page of PAGES) {
  eq(html(site, page).match(/http-equiv="Content-Security-Policy" content="([^"]*)"/)?.[1].split('; ')[0], "default-src 'none'", `${site}/${page}: the policy stops everything that it does not name`);
}
for (const page of PAGES) eq(/<script [^>]*data-website-id="[^"]*" data-exclude-search="true"/.test(html('all-on', page)), true, `${page}: what follows a ? in an address is not counted`);
const privacy = (site: string) => { const page = text(html(site, 'privacy.html')); return ['are deleted after two years.', 'Tell us the time and the browser', 'We do not count visits.', 'cannot find a single visitor'].map(s => page.includes(s)); };
eq([privacy('all-on'), privacy('off')], [[true, true, false, false], [false, false, true, true]], 'the privacy page says what the site does');

// Commands, against the README.
const readme = readFileSync(publicDoc('README.md'), 'utf8');
const readmeLines = [...readme.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].flatMap(m => m[1].split('\n'));
const commandsOf = (part: string) => [...part.matchAll(/^\$ (.+)$/gm)].map(m => m[1]);
const front = html('now', 'index.html');
const install = commandsOf(text(front.split('id="install"')[1].split('</section>')[0]));
eq(install.length, 3, 'CONTROL the commands under Install are found');
eq(['node --version', ...install.slice(0, 3)].filter(c => !llms.includes(`\`${c}\``)), [], 'llms.txt has the same commands');
for (const command of install) eq(readmeLines.includes(command), true, `Install: README has the line "${command}"`);
for (const command of commandsOf(text(front))) eq(readmeLines.includes(command) || readme.includes(`\`${command}\``), true, `README has the command "${command}"`);

// A copy of the repository may have checks of its own.
const own = join(ROOT, 'local/site-test.ts');
if (existsSync(own)) {
  const { check } = await import(own);
  for (const file of all.filter(f => ['.html', '.css', '.js', '.svg', '.txt'].includes(extname(f)))) eq(check(readFileSync(join(folder('all-on'), file), 'utf8')), [], `${file}: local/site-test.ts`);
  for (const page of PAGES) eq(check(html('now', page)), [], `${page}: local/site-test.ts`);
}

// ── In a browser ────────────────────────────────────────────────────────────
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.mp4': 'video/mp4' };
const server = createServer((req, res) => {
  const path = posix.normalize(decodeURIComponent(new URL(req.url!, 'http://x').pathname));
  const file = join(temp, path.endsWith('/') ? `${path}index.html` : path);
  if (!existsSync(file) || !extname(file)) {
    // GitHub Pages answers with 404.html.
    const missing = join(temp, ...path.split('/').slice(1, 3), '404.html');
    if (existsSync(missing)) res.writeHead(404, { 'Content-Type': TYPES['.html'] }).end(readFileSync(missing));
    else res.writeHead(404).end();
    return;
  }
  res.writeHead(200, { 'Content-Type': TYPES[extname(file)] ?? 'text/plain' }).end(readFileSync(file));
});
await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// What sticks out to the right, except in something that scrolls by itself or is only spoken.
const sticksOut = (page: Page) => page.evaluate(() => {
  const width = document.documentElement.clientWidth;
  const found = document.documentElement.scrollWidth > width ? [`the page is ${document.documentElement.scrollWidth} wide`] : [];
  for (const el of document.body.querySelectorAll('*')) {
    const box = el.getBoundingClientRect();
    if (box.width === 0 || (box.right <= width + 0.5 && box.left >= -0.5) || el.closest('.columns > *, .spoken')) continue;
    found.push(`${el.tagName}.${el.getAttribute('class')} ${Math.round(box.left)}–${Math.round(box.right)}`);
  }
  // Text that is cut off by its own box.
  for (const el of document.body.querySelectorAll('pre, p, li, h1, h2, h3, a, button, .card-title')) {
    if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline') found.push(`cut off: ${el.tagName} ${el.textContent!.trim().slice(0, 40)}`);
  }
  return found;
});

// The contrast between a colour and what is behind it, layer by layer, painted on a canvas: that
// reads all ways to write a colour. Put in every page as window.ratio(colour, element).
function addRatio() {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const ink = canvas.getContext('2d', { willReadFrequently: true })!;
  const light = (colours: string[]) => {
    ink.clearRect(0, 0, 1, 1);
    for (const c of colours) { ink.fillStyle = c; ink.fillRect(0, 0, 1, 1); }
    const [r, g, b] = [...ink.getImageData(0, 0, 1, 1).data].map(v => v / 255).map(v => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  (window as any).ratio = (colour: string, el: Element) => {
    const behind: string[] = [];
    for (let at: Element | null = el; at; at = at.parentElement) behind.unshift(getComputedStyle(at).backgroundColor);
    const [a, b] = [light([...behind, colour]), light(behind)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  };
}

const contrast = (page: Page) => page.evaluate(() => {
  const low: string[] = [];
  let texts = 0, least = 99;
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const el = walk.currentNode.parentElement!;
    if (!walk.currentNode.textContent!.trim() || !el.getClientRects().length || el.closest('.spoken')) continue;
    const ratio = (window as any).ratio(getComputedStyle(el).color, el);
    texts++;
    least = Math.min(least, ratio);
    if (ratio < 4.5) low.push(`${ratio.toFixed(2)} ${el.textContent!.trim().slice(0, 40)}`);
  }
  return { low, texts, least };
});

// Goes through the page with Tab. For each stop: its name, and what is wrong with its ring. The ring
// must be 2 px, 3:1 against what it lies on, and not cut off by a box around it.
async function tabStops(page: Page) {
  const stops: { name: string; wrong: string[]; }[] = [];
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); window.scrollTo(0, 0); });
  for (let i = 0; i < 40; i++) {
    await page.keyboard.press('Tab');
    const stop = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el || el === document.body || el.hasAttribute('data-seen')) return null;
      el.setAttribute('data-seen', '');
      const style = getComputedStyle(el), offset = parseFloat(style.outlineOffset), width = parseFloat(style.outlineWidth);
      const wrong: string[] = [];
      if (style.outlineStyle !== 'solid' || width < 2) wrong.push('no ring');
      else {
        const ratio = (window as any).ratio(style.outlineColor, offset < 0 ? el : el.parentElement);
        if (ratio < 3) wrong.push(`${ratio.toFixed(2)}:1`);
        const box = el.getBoundingClientRect(), out = offset + width;
        for (let at = el.parentElement; at && at !== document.body; at = at.parentElement) {
          if (getComputedStyle(at).overflowX === 'visible') continue;
          const edge = at.getBoundingClientRect();
          if (box.left - out < edge.left - 0.5 || box.right + out > edge.right + 0.5 || box.top - out < edge.top - 0.5 || box.bottom + out > edge.bottom + 0.5) wrong.push('cut off');
        }
      }
      return { name: el.getAttribute('aria-label') ?? el.textContent!.trim(), wrong };
    });
    if (!stop) break;
    stops.push(stop);
  }
  await page.evaluate(() => { for (const el of document.querySelectorAll('[data-seen]')) el.removeAttribute('data-seen'); });
  return stops;
}

const browser = await (await loadChromium()).launch();
let least = 99;
try {
  for (const site of ['now', 'all-on', 'off']) {
    const counts = site === 'all-on' || (site === 'now' && config.umamiWebsiteId !== '');
    for (const theme of THEMES) {
      const ctx = await browser.newContext({ locale: 'en-US', colorScheme: theme, reducedMotion: 'reduce' });
      await ctx.addInitScript(addRatio);
      const foreign: string[] = [], failed: string[] = [], errors: string[] = [];
      await ctx.route(url => url.origin !== base, route => {
        const { url, method } = { url: route.request().url(), method: route.request().method() };
        foreign.push(url);
        if (!counts) return route.abort();
        if (url === 'https://cloud.umami.is/script.js') {
          return route.fulfill({ contentType: 'text/javascript', body: `fetch('https://gateway.umami.is/api/send', { method: 'POST', body: document.currentScript.dataset.websiteId });` });
        }
        return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, body: method === 'POST' ? '{}' : '' });
      });
      const page = await ctx.newPage();
      page.on('response', r => { if (r.status() >= 400) failed.push(r.url()); });
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      page.on('pageerror', e => errors.push(e.message));
      for (const name of PAGES) {
        const where = `${site}/${name}, ${theme}`;
        foreign.length = 0;
        await page.setViewportSize({ width: 1280, height: 900 });
        await page.goto(`${base}/${site}/wahssboard/${name}`);
        await page.evaluate(() => { for (const img of document.images) img.loading = 'eager'; return Promise.all([document.fonts.ready, ...[...document.images].map(i => i.decode().catch(() => {}))]).then(() => null); });
        await page.waitForLoadState('networkidle');
        eq([...new Set(foreign)], counts ? ['https://cloud.umami.is/script.js', 'https://gateway.umami.is/api/send'] : [], `${where}: calls to other servers`);
        for (const width of WIDTHS) {
          await page.setViewportSize({ width, height: 900 });
          // What is folded away is tested open. The stops for the keyboard are tested as the page is.
          await page.evaluate(() => { for (const d of document.querySelectorAll('details')) d.open = true; });
          eq(await sticksOut(page), [], `${where}, ${width} px: nothing outside the edge`);
          const { low, texts, least: here } = await contrast(page);
          eq(texts > 10, true, `CONTROL ${where}: the texts are found`);
          eq(low, [], `${where}, ${width} px: contrast at least 4.5:1`);
          least = Math.min(least, here);
        }
        await page.evaluate(() => { for (const d of document.querySelectorAll('details')) d.open = false; });
        eq(await page.evaluate(() => [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family).sort().join()), 'Geist Mono Variable,Inter Variable'.slice(name === 'index.html' ? 0 : 20), `${where}: the fonts are loaded`);

        for (const width of [390, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          const stops = await tabStops(page);
          const links = await page.evaluate(() => [...document.querySelectorAll('a, button:not([hidden]), summary, .columns')].filter(el => el.checkVisibility({ contentVisibilityAuto: true })).length);
          eq(stops.length, links, `${where}, ${width} px: Tab reaches everything that can be used`);
          eq(stops.filter(s => s.wrong.length), [], `${where}, ${width} px: the focus is seen`);
        }
        if (name === 'index.html') {
          // Chromium gives a box that scrolls a stop of its own, Safari only with tabindex.
          await page.setViewportSize({ width: 390, height: 900 });
          const columns = page.locator('.columns');
          eq(await columns.getAttribute('tabindex'), '0', `${where}: the columns have a stop for the keyboard`);
          await columns.focus();
          // On a busy computer, a key right after the page has changed its width can come too early.
          eq(await until(async () => { await page.keyboard.press('ArrowRight'); return columns.evaluate(el => el.scrollLeft > 0); }, 30_000, 250), true, `${where}: an arrow key scrolls the columns`);
        }

        const levels = await page.evaluate(() => [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(h => Number(h.tagName[1])));
        eq([levels[0], levels.filter(l => l === 1).length, levels.every((l, i) => i === 0 || l <= levels[i - 1] + 1)], [1, 1, true], `${where}: one h1, first, and no level is skipped (${levels.join(' ')})`);
        eq(await page.evaluate(() => [
          ...[...document.images].filter(i => !i.alt.trim()).map(i => i.src),
          ...[...document.querySelectorAll('svg')].filter(s => s.getAttribute('aria-hidden') !== 'true').map(() => 'an svg that is read out'),
          ...[...document.querySelectorAll('video')].filter(v => !v.getAttribute('aria-label')).map(() => 'a video'),
          ...[...document.querySelectorAll('a, button')].filter(a => !a.textContent!.trim()).map(() => 'a link without text'),
        ]), [], `${where}: every picture and link has a text`);
        eq(await page.evaluate(async () => [
          document.cookie, localStorage.length, sessionStorage.length, (await indexedDB.databases()).length,
          (await caches.keys()).length, (await navigator.serviceWorker.getRegistrations()).length,
        ]), ['', 0, 0, 0, 0, 0], `${where}: nothing is saved in the browser`);
      }
      eq(await ctx.cookies(), [], `${site}, ${theme}: no cookies`);
      eq(failed, [], `${site}, ${theme}: every file is there`);
      eq(errors, [], `${site}, ${theme}: no errors, and nothing is stopped by the policy`);

      if (site === 'all-on') {
        await page.goto(`${base}/${site}/wahssboard/index.html`);
        const state = () => page.evaluate(() => { const v = document.querySelector('video')!; return [v.controls, v.autoplay, document.querySelector('button')!.hidden]; });
        eq(await state(), [false, false, false], `${theme}: the film waits, with a button`);
        await page.getByRole('button', { name: 'Play the film' }).click();
        eq(await state(), [true, false, true], `${theme}: the button gives the film its controls`);
      }
      await ctx.close();
    }
  }

  // The file and the board on the page, against the format. Read as text, as a visitor would copy it.
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`${base}/now/wahssboard/`);
  const shown = await page.evaluate(() => {
    const lines = (selector: string) => [...document.querySelectorAll(`${selector} .line`)].map(l => l.textContent);
    const own = (el: Element) => { const copy = el.cloneNode(true) as Element; for (const s of copy.querySelectorAll('.spoken')) s.remove(); return copy.textContent!.replace(/\s+/g, ' ').trim(); };
    return {
      file: lines('.file').join('\n'), mark: lines('.file .same-mark').join('\n'),
      columns: [...document.querySelectorAll('.column')].map(c => ({ name: own(c.querySelector('.column-name')!), count: own(c.querySelector('.pill')!), cards: [...c.querySelectorAll('li')].map(own) })),
      rail: [...document.querySelectorAll('.rail > div')].map(own), markedCard: [...document.querySelectorAll('.card.same-mark .card-title')].map(own),
      proofs: [...document.querySelectorAll('.proof')].map(p => p.textContent!),
    };
  });
  eq(planText.startsWith(shown.file), true, 'the file on the page is the beginning of the plan, line by line');
  const [backlog] = parsePlan(shown.file).columns;
  eq([backlog.name, backlog.cards[0].raw.trim(), backlog.cards.flatMap(c => c.warnings)], ['Backlog', shown.mark, []], 'the marked lines are the first card, as the board reads them');
  eq(shown.markedCard, [backlog.cards[0].title], 'the marked card on the board is the same card');
  eq(shown.columns, [
    { name: 'Backlog', count: '4', cards: ['The timer drifts when the phone sleepsBug S', 'Export to CSVStory M', 'Later this winter', 'Share a recipe with a linkStory L', 'Pick an icon for the appTask XS'] },
    { name: 'Doing', count: '1', cards: ['Remember the last recipeStory M 2/3 3'] },
  ], 'the board has the cards of the plan');
  eq(shown.rail, ['Review 1', 'Done 2'], 'the columns to the right');
  eq(shown.proofs[1], [...parsePlan(planText).columns.map(c => [c.name, c.cards.filter(card => !card.isHeader).length] as const)].filter(([name]) => name !== 'Backlog').map(c => c.join(' ')).join('\n'), 'the numbers beside "See what is going on" are those of the plan');

  const lost = await browser.newPage();
  eq((await lost.goto(`${base}/now/wahssboard/docs/old/page`))?.status(), 404, 'CONTROL there is no such page');
  eq(await lost.evaluate(() => document.fonts.ready.then(() => [document.querySelector('h1')?.textContent, getComputedStyle(document.body).fontFamily.split(',')[0]])), ['There is no page here', '"Inter Variable"'], 'an address that is wrong gives the 404 page, with its style');
  await lost.getByRole('link', { name: 'the front page' }).click();
  eq(await until(async () => new URL(lost.url()).pathname === '/now/wahssboard/index.html', 5000), true, 'and its link leads to the front page');

  if (process.argv.includes('--pictures')) {
    mkdirSync(pictures, { recursive: true });
    for (const theme of THEMES) for (const [device, width] of [['computer', 1280], ['phone', 390]] as const) for (const name of PAGES) for (const site of ['now', 'all-on']) {
      const ctx = await browser.newContext({ colorScheme: theme, viewport: { width, height: 900 }, deviceScaleFactor: 2 });
      await ctx.route(url => url.origin !== base, route => route.abort());
      const p = await ctx.newPage();
      await p.goto(`${base}/${site}/wahssboard/${name}`);
      await p.evaluate(() => { for (const img of document.images) img.loading = 'eager'; return Promise.all([document.fonts.ready, ...[...document.images].map(i => i.decode().catch(() => {}))]).then(() => null); });
      await p.screenshot({ path: join(pictures, `${name.replace('.html', '')}-${device}-${theme}${site === 'now' ? '' : '-all-on'}.png`), fullPage: true });
      await ctx.close();
    }
  }
} finally {
  await browser.close();
  server.close();
  rmSync(temp, { recursive: true, force: true });
}
console.log(`lowest contrast: ${least.toFixed(2)}:1`);
process.exit(finish());
